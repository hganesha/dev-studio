import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_STUDIO_WORKSPACE_ID, type GitHubAppConnection, type GitHubInstallationRecord, type GitHubPermissions, type Repository, type RepositoryBinding } from "../contracts/index.ts";
import { ensureDir, git, run } from "../common/fsutil.ts";
import { newId, nowIso } from "../common/canonical.ts";
import type { OperationalStore } from "../persistence/store.ts";
import type { EventLedger } from "../evidence-ledger/ledger.ts";
import { checkSecretValue, type SecretStore } from "../persistence/secrets.ts";
import { appJwt } from "./jwt.ts";
import { CredentialBroker, GitHubAccessError, type Fetcher } from "./broker.ts";
import { DELIVERY_PERMISSIONS, missingPermissions, OBSERVATION_PERMISSIONS, OPERATION_PERMISSIONS, PERMISSION_WORDS, REQUIRED_PERMISSIONS } from "./permissions.ts";
import { gitTransport, remoteUrl, type GitRunner } from "./transport.ts";

export { DEFAULT_STUDIO_WORKSPACE_ID };

export const PRIVATE_KEY = "github-app-private-key";
export const WEBHOOK_SECRET = "github-webhook-secret";
type ConnectionSecret = typeof PRIVATE_KEY | typeof WEBHOOK_SECRET;

/** Who changes a connection: a signed-in person (the same rule as every other secret). */
export interface Actor { id: string; role: string }
function person(actor: Actor | undefined): string {
  if (!actor) throw Object.assign(new Error("GitHub connections hold secrets, so only a signed-in person can change them. Start the server with DEVSTUDIO_AUTH_FILE and sign in."), { status: 403 });
  if (actor.role === "runner") throw Object.assign(new Error("A runner cannot change GitHub connections"), { status: 403 });
  return actor.id;
}

const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const positive = (value: unknown) => typeof value === "number" ? value : typeof value === "string" && /^\d{1,15}$/.test(value.trim()) ? Number(value) : NaN;
const apiBaseFor = (host: string) => host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`;

/**
 * wave2-B1: one plain sentence about what an installation's grant lacks. Delivery permissions first; an installation from before
 * CI visibility keeps delivering, and only CI says what it cannot see.
 */
export function permissionDetail(permissions: GitHubPermissions): string | undefined {
  const delivery = missingPermissions(permissions, DELIVERY_PERMISSIONS), observation = missingPermissions(permissions, OBSERVATION_PERMISSIONS);
  const words = (list: string[]) => list.map(p => `${PERMISSION_WORDS[p.split(":")[0]] ?? p.split(":")[0]} ${p.split(":")[1]}`).join(", ");
  if (delivery.length) return `The installation does not grant ${delivery.join(", ")}, which delivery needs.${observation.length ? ` CI is not visible without ${words(observation)}.` : ""}`;
  if (observation.length) return `Delivery works. To see CI here, grant ${words(observation)} on GitHub, then refresh.`;
  return undefined;
}

export interface GitHubServiceDeps {
  tenant?: { appId: number; installationId: number; owner: string };
  store: OperationalStore; ledger: EventLedger; secrets: SecretStore; dataDir: string;
  /** Registers a managed clone as a Studio repository (the platform's own registration). */
  registerRepository: (path: string, name?: string, projectId?: string) => Promise<Repository>;
  /** The Studio workspace a project belongs to, or undefined for an unknown project; and whether a workspace exists. */
  projectWorkspace?: (projectId: string) => string | undefined;
  workspaceExists?: (studioWorkspaceId: string) => boolean;
  /** Fixture HTTP transport in tests; GitHub's REST API otherwise. */
  fetcher?: Fetcher;
  /** Fixture Git transport in tests; the system git otherwise. */
  git?: GitRunner;
  now?: () => number;
}

/**
 * GitHub App connections, installations and repository bindings (docs/github-integration-plan.md §3, Phase 1). Nothing here
 * returns a secret or a token: views carry whether a secret is set, what GitHub granted, and which repositories are bound.
 */
export function createGitHubService(d: GitHubServiceDeps) {
  const s = () => d.store.state;
  const tenant = d.tenant;
  if (tenant && (Object.values(s().githubApps).some(app => app.host !== "github.com" || app.appId !== tenant.appId || app.expectedOwner !== tenant.owner) ||
      Object.values(s().githubInstallations).some(i => i.installationId !== tenant.installationId || i.account.login.toLowerCase() !== tenant.owner) ||
      Object.values(s().repositoryBindings).some(b => b.installationId !== tenant.installationId || b.owner.toLowerCase() !== tenant.owner))) {
    throw Error("Stored GitHub bindings do not match the installation");
  }
  const fetcher = d.fetcher ?? fetch;
  const runner = d.git ?? run;
  const now = d.now ?? Date.now;
  const record = (eventType: string, payload: Record<string, unknown>, by?: string) =>
    d.ledger.emitEvent({ eventType, initiativeId: "-", ...(by ? { actor: { type: "human", identity: by } as const } : {}), payload });

  const connection = (id: string) => {
    const found = s().githubApps[id];
    if (!found) throw new GitHubAccessError("Unknown GitHub connection", 404);
    return found;
  };
  const broker = new CredentialBroker(connectionId => {
    const app = connection(connectionId);
    if (app.state !== "active") throw new GitHubAccessError("the GitHub connection was revoked");
    return { connectionId, host: app.host, apiBase: app.apiBase, appId: app.appId, keyGeneration: app.keyGeneration,
      privateKey: () => {
        const key = d.secrets.read({ kind: "connection", id: connectionId }, PRIVATE_KEY);
        if (!key) throw new GitHubAccessError("the GitHub App private key is not set; set it in Settings → Connections");
        return key;
      } };
  }, fetcher, now);

  // wave2-B1: an installation verified before CI visibility existed is compared with what Studio asks for now, so it shows the
  // read permissions it lacks (it keeps delivering)
  const outdated = Object.values(s().githubInstallations).filter(i => i.state === "active" && missingPermissions(i.permissions).join() !== i.missingPermissions.join());
  if (outdated.length) d.store.mutate(() => { for (const i of outdated) Object.assign(i, { missingPermissions: missingPermissions(i.permissions), detail: permissionDetail(i.permissions) }); });

  /** Ask GitHub who this App is with a candidate key, before anything is stored. */
  async function checkApp(apiBase: string, appId: number, slug: string, privateKey: string) {
    let response: Response;
    try {
      response = await fetcher(`${apiBase}/app`, { redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${appJwt(appId, privateKey, now())}` } });
    } catch (e) { throw new Error(`could not reach GitHub to verify the App (${e instanceof Error ? e.message : e})`); }
    if (response.status === 401) throw new GitHubAccessError("GitHub did not accept this App ID and private key together", 400);
    if (!response.ok) throw new Error(`could not verify the GitHub App (HTTP ${response.status})`);
    const app = await response.json() as { id?: number; slug?: string };
    if (app.id !== appId || (app.slug && app.slug !== slug)) throw new GitHubAccessError(`GitHub says this key belongs to ${app.slug ?? "another App"} (${app.id}), not ${slug} (${appId})`, 400);
  }

  function installationKey(connectionId: string, installationId: number) { return `${connectionId}:${installationId}`; }

  /** The whole picture for Settings → Connections. No values: only whether each secret is set and when. */
  function view() {
    const secretsOf = (id: string) => [PRIVATE_KEY, WEBHOOK_SECRET].map(name => {
      const info = d.secrets.list({ kind: "connection", id }).find(entry => entry.name === name);
      return { name, label: d.secrets.kinds[name]?.label ?? name, set: Boolean(info), ...(info && { updatedAt: info.updatedAt, updatedBy: info.updatedBy }) };
    });
    return {
      connections: Object.values(s().githubApps).map(app => ({
        ...app, secrets: secretsOf(app.id),
        installations: Object.values(s().githubInstallations).filter(i => i.connectionId === app.id),
      })),
      bindings: Object.values(s().repositoryBindings),
      requiredPermissions: REQUIRED_PERMISSIONS,
      operationPermissions: OPERATION_PERMISSIONS,
      legacyTokenConfigured: Boolean(process.env.DEVSTUDIO_GITHUB_TOKEN),
      credentials: { cached: broker.cached, minted: broker.minted },
    };
  }

  /** Register an App (identity, host, key and optional webhook secret). The key is checked with GitHub before it is stored. */
  async function register(input: Record<string, unknown>, actor: Actor | undefined) {
    const by = person(actor);
    const host = typeof input.host === "string" && input.host.trim() ? input.host.trim().toLowerCase() : "github.com";
    const appId = positive(input.appId);
    const slug = typeof input.slug === "string" ? input.slug.trim().toLowerCase() : "";
    if (tenant && (appId !== tenant.appId || host !== "github.com" || (input.expectedOwner && String(input.expectedOwner).toLowerCase() !== tenant.owner))) {
      throw new GitHubAccessError("This GitHub App is outside the tenant boundary", 403);
    }
    const expectedOwner = tenant?.owner ?? (typeof input.expectedOwner === "string" && input.expectedOwner.trim() ? input.expectedOwner.trim() : undefined);
    if (!HOST.test(host)) throw new GitHubAccessError("Give the GitHub host name, for example github.com", 400);
    if (!Number.isSafeInteger(appId) || appId < 1) throw new GitHubAccessError("Give the App ID GitHub shows on the App's settings page", 400);
    if (!SLUG.test(slug)) throw new GitHubAccessError("Give the App's slug (the name in its github.com/apps/ address)", 400);
    if (expectedOwner && !LOGIN.test(expectedOwner)) throw new GitHubAccessError("The expected owner is a GitHub organization or user name", 400);
    const privateKey = checkSecretValue(input.privateKey, "pem");
    const webhookSecret = input.webhookSecret === undefined || input.webhookSecret === "" ? undefined : checkSecretValue(input.webhookSecret);
    if (Object.values(s().githubApps).some(app => app.state === "active" && app.host === host && app.appId === appId)) {
      throw new GitHubAccessError("This App is already connected; replace its key instead", 409);
    }
    const apiBase = apiBaseFor(host);
    await checkApp(apiBase, appId, slug, privateKey);
    const app: GitHubAppConnection = { id: newId("GHAPP"), host, apiBase, appId, slug, ...(expectedOwner && { expectedOwner }),
      keyGeneration: 1, state: "active", createdAt: nowIso(), createdBy: by, updatedAt: nowIso() };
    d.secrets.set({ kind: "connection", id: app.id }, PRIVATE_KEY, privateKey, by);
    if (webhookSecret) d.secrets.set({ kind: "connection", id: app.id }, WEBHOOK_SECRET, webhookSecret, by);
    d.store.mutate(st => { st.githubApps[app.id] = app; });
    record("github.connection.registered", { connectionId: app.id, host, appId, slug, expectedOwner: expectedOwner ?? null }, by);
    return view().connections.find(c => c.id === app.id)!;
  }

  /** Replace the private key (rotation) or the webhook secret. A new key is checked first, then every cached token is dropped. */
  async function setSecret(connectionId: string, name: unknown, value: unknown, actor: Actor | undefined) {
    const by = person(actor);
    const app = connection(connectionId);
    if (app.state !== "active") throw new GitHubAccessError("the GitHub connection was revoked; register the App again");
    if (name !== PRIVATE_KEY && name !== WEBHOOK_SECRET) throw new GitHubAccessError(`Unknown secret; a connection has ${PRIVATE_KEY} and ${WEBHOOK_SECRET}`, 400);
    const checked = checkSecretValue(value, name === PRIVATE_KEY ? "pem" : "token");
    if (name === PRIVATE_KEY) await checkApp(app.apiBase, app.appId, app.slug, checked);
    const { replaced } = d.secrets.set({ kind: "connection", id: connectionId }, name as ConnectionSecret, checked, by);
    if (name === PRIVATE_KEY) {
      d.store.mutate(() => { app.keyGeneration++; app.updatedAt = nowIso(); });
      broker.purge({ connectionId });
    }
    record("github.connection.secret_replaced", { connectionId, name, replaced, keyGeneration: app.keyGeneration }, by);
    return { name, set: true, replaced };
  }

  function bindingsOf(filter: (b: RepositoryBinding) => boolean) { return Object.values(s().repositoryBindings).filter(filter); }
  function markBindings(list: RepositoryBinding[], state: RepositoryBinding["state"], reason: string) {
    const changed = list.filter(b => b.state !== state || b.reason !== reason);
    if (!changed.length) return;
    d.store.mutate(() => { for (const b of changed) Object.assign(b, { state, reason, updatedAt: nowIso() }); });
    for (const b of changed) {
      broker.purge({ repositoryId: b.githubRepositoryId });
      record("github.repository.unavailable", { bindingId: b.id, repositoryId: b.repositoryId, githubRepositoryId: b.githubRepositoryId, state, reason });
    }
  }

  async function listRepositories(connectionId: string, installationId: number) {
    const repos: GitHubInstallationRecord["repositories"] = [];
    for (let page = 1; page <= 50; page++) {
      const response = await broker.asInstallation({ connectionId, installationId, operation: "inventory" }, `/installation/repositories?per_page=100&page=${page}`);
      if (!response.ok) throw new Error(`could not list the installation's repositories (HTTP ${response.status})`);
      const data = await response.json() as { repositories?: { id?: number; name?: string; owner?: { login?: string }; private?: boolean; default_branch?: string }[] };
      const batch = data.repositories ?? [];
      for (const repo of batch) {
        if (!Number.isSafeInteger(repo.id) || !repo.name || !REPO_NAME.test(repo.name) || !repo.owner?.login || !LOGIN.test(repo.owner.login)) continue;
        if (tenant && repo.owner.login.toLowerCase() !== tenant.owner) throw new GitHubAccessError("Repository outside the tenant organization", 403);
        repos.push({ id: repo.id!, owner: repo.owner.login, name: repo.name, private: repo.private, defaultBranch: repo.default_branch });
      }
      if (batch.length < 100) break;
    }
    return repos;
  }

  /**
   * Ask GitHub about one installation and reconcile what Studio holds: the grant against the required permissions, suspension,
   * removal, and which bound repositories it can still reach (renames are followed, removals make a binding unavailable).
   */
  async function verifyInstallation(connectionId: string, installationIdInput: unknown, opts: { by?: string; adding?: boolean } = {}) {
    const app = connection(connectionId);
    if (app.state !== "active") throw new GitHubAccessError("the GitHub connection was revoked");
    const installationId = positive(installationIdInput);
    if (tenant && installationId !== tenant.installationId) throw new GitHubAccessError("Installation outside the tenant organization", 403);
    if (!Number.isSafeInteger(installationId) || installationId < 1) throw new GitHubAccessError("Give the installation ID (the number at the end of the installation's settings address)", 400);
    const key = installationKey(connectionId, installationId);
    const before = s().githubInstallations[key];
    if (!before && !opts.adding) throw new GitHubAccessError("That installation is not connected", 404);
    const response = await broker.asApp(connectionId, `/app/installations/${installationId}`);
    const mine = () => bindingsOf(b => b.connectionId === connectionId && b.installationId === installationId && b.state !== "revoked");
    if (response.status === 404) {
      if (!before) throw new GitHubAccessError("GitHub has no such installation of this App", 404);
      d.store.mutate(() => Object.assign(before, { state: "removed", removedAt: before.removedAt ?? nowIso(), verifiedAt: nowIso(),
        detail: "The App was uninstalled, or this installation was deleted on GitHub." }));
      broker.purge({ connectionId, installationId });
      markBindings(mine(), "unavailable", "The GitHub App installation was removed.");
      record("github.installation.removed", { connectionId, installationId }, opts.by);
      return before;
    }
    if (!response.ok) throw new Error(`could not read the installation from GitHub (HTTP ${response.status})`);
    const data = await response.json() as { id?: number; account?: { login?: string; id?: number; type?: string }; permissions?: Record<string, string>;
      repository_selection?: "all" | "selected"; suspended_at?: string | null };
    const login = data.account?.login;
    if (data.id !== installationId || !login || !LOGIN.test(login)) throw new Error("GitHub returned an installation Studio cannot read");
    if (app.expectedOwner && login.toLowerCase() !== app.expectedOwner.toLowerCase()) {
      throw new GitHubAccessError(`This installation belongs to ${login}, not ${app.expectedOwner}, which this connection is limited to`);
    }
    const permissions = Object.fromEntries(Object.entries(data.permissions ?? {}).filter(([, level]) => ["read", "write", "admin"].includes(level))) as GitHubPermissions;
    const next: GitHubInstallationRecord = {
      id: key, connectionId, installationId, account: { login, id: data.account?.id, type: data.account?.type },
      repositorySelection: data.repository_selection, permissions, missingPermissions: missingPermissions(permissions),
      repositories: before?.repositories ?? [], state: "active", verifiedAt: nowIso(),
    };
    if (data.suspended_at) {
      Object.assign(next, { state: "suspended", suspendedAt: data.suspended_at, detail: "The installation is suspended on GitHub; Studio will not use it until it is unsuspended." });
      broker.purge({ connectionId, installationId });
    } else {
      next.repositories = await listRepositories(connectionId, installationId);
      const detail = permissionDetail(permissions);
      if (detail) next.detail = detail;
    }
    d.store.mutate(st => { st.githubInstallations[key] = next; });
    if (next.state === "suspended") {
      markBindings(mine(), "unavailable", "The GitHub App installation is suspended.");
      record("github.installation.suspended", { connectionId, installationId }, opts.by);
      return next;
    }
    // follow renames; a repository no longer in the list is no longer reachable through this installation
    const reachable = new Map(next.repositories.map(r => [r.id, r]));
    const gone = mine().filter(b => !reachable.has(b.githubRepositoryId));
    markBindings(gone, "unavailable", "The repository was removed from the GitHub App installation.");
    const back = mine().filter(b => reachable.has(b.githubRepositoryId));
    d.store.mutate(() => {
      for (const b of back) {
        const repo = reachable.get(b.githubRepositoryId)!;
        Object.assign(b, { owner: repo.owner, name: repo.name, state: "bound", reason: undefined, updatedAt: nowIso() });
      }
    });
    record("github.installation.verified", { connectionId, installationId, account: login, repositories: next.repositories.length,
      missingPermissions: next.missingPermissions }, opts.by);
    return next;
  }

  async function addInstallation(connectionId: string, installationId: unknown, actor: Actor | undefined) {
    const by = person(actor);
    return verifyInstallation(connectionId, installationId, { by, adding: true });
  }

  /** Re-check every installation of a connection (the Refresh button, and after a denial). */
  async function refresh(connectionId: string, actor?: Actor) {
    const out = [];
    for (const inst of Object.values(s().githubInstallations).filter(i => i.connectionId === connectionId)) {
      out.push(await verifyInstallation(connectionId, inst.installationId, { by: actor?.id }));
    }
    return out;
  }

  /** Disconnect: forget the App's secrets and every cached token; every binding through it stops working. Nothing on GitHub changes. */
  function revoke(connectionId: string, actor: Actor | undefined) {
    const by = person(actor);
    const app = connection(connectionId);
    broker.purge({ connectionId });
    const removed = d.secrets.removeAll({ kind: "connection", id: connectionId });
    d.store.mutate(() => Object.assign(app, { state: "revoked", revokedAt: nowIso(), revokedBy: by, updatedAt: nowIso() }));
    markBindings(bindingsOf(b => b.connectionId === connectionId && b.state !== "revoked"), "revoked", "The GitHub connection was revoked in Studio.");
    record("github.connection.revoked", { connectionId, secretsRemoved: removed }, by);
    return view().connections.find(c => c.id === connectionId)!;
  }

  // ───────── repository bindings ─────────

  function bindingFor(repositoryId: string) {
    const all = bindingsOf(b => b.repositoryId === repositoryId);
    return all.find(b => b.state === "bound") ?? all.at(-1);
  }

  /**
   * The only way to a bound repository's credentials. Refuses a repository that is not bound in this Studio workspace, a binding
   * that is unavailable or revoked, a revoked connection, an installation that is not active, and a repository the installation
   * no longer lists, whatever the origin URL or a request body says.
   */
  function requireBinding(repositoryId: string, studioWorkspaceId = DEFAULT_STUDIO_WORKSPACE_ID) {
    const binding = bindingFor(repositoryId);
    if (!binding) throw new GitHubAccessError("this repository is not bound to a GitHub App installation in Studio");
    if (binding.studioWorkspaceId !== studioWorkspaceId) throw new GitHubAccessError("this repository is bound in another Studio workspace");
    if (binding.state !== "bound") throw new GitHubAccessError(binding.reason ?? "this repository's GitHub binding is not active");
    const app = s().githubApps[binding.connectionId];
    if (!app || app.state !== "active") throw new GitHubAccessError("the GitHub connection for this repository was revoked");
    const installation = s().githubInstallations[installationKey(binding.connectionId, binding.installationId)];
    if (!installation || installation.state !== "active") throw new GitHubAccessError(installation?.detail ?? "the GitHub App installation is not active");
    if (!installation.repositories.some(r => r.id === binding.githubRepositoryId)) throw new GitHubAccessError("the repository is not part of the GitHub App installation");
    return { binding, app, installation };
  }

  const managedPath = (host: string, githubRepositoryId: number) => resolve(ensureDir(join(d.dataDir, "github", host)), String(githubRepositoryId));

  /** Fetch one branch of a bound repository into its managed clone and return the immutable commit it resolved to. */
  async function fetchSource(repositoryId: string, requestedBranch?: string, studioWorkspaceId = DEFAULT_STUDIO_WORKSPACE_ID) {
    const { binding, app } = requireBinding(repositoryId, studioWorkspaceId);
    const repo = s().repositories[repositoryId];
    if (!repo) throw new GitHubAccessError("unknown repository", 404);
    const branch = requestedBranch ?? binding.defaultBranch;
    if (!branch || (await git(repo.path, "check-ref-format", `refs/heads/${branch}`)).code) throw new GitHubAccessError("invalid branch name", 400);
    const token = await broker.token({ connectionId: app.id, installationId: binding.installationId, operation: "fetch", repositoryIds: [binding.githubRepositoryId] });
    const transport = gitTransport(runner, app.host, token);
    const url = remoteUrl(app.host, binding.owner, binding.name);
    const fetched = await transport(repo.path, ["fetch", "--quiet", "--no-tags", url, `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    if (fetched.code) {
      throw new GitHubAccessError(/couldn't find remote ref|not found/i.test(fetched.stderr) ? `the branch ${branch} does not exist on GitHub` : `could not fetch ${binding.owner}/${binding.name} from GitHub`, 502);
    }
    const commit = (await git(repo.path, "rev-parse", "--verify", `refs/remotes/origin/${branch}^{commit}`)).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("GitHub returned no commit for the branch");
    const current = (await git(repo.path, "symbolic-ref", "--quiet", "--short", "HEAD")).stdout.trim();
    // the managed clone is Studio's own; nobody edits it, so its branch simply follows GitHub
    const moved = current === branch ? await git(repo.path, "reset", "--quiet", "--hard", commit) : await git(repo.path, "update-ref", `refs/heads/${branch}`, commit);
    if (moved.code) throw new Error(`could not update the managed clone: ${moved.stderr.trim()}`);
    d.store.mutate(() => { binding.fetched = { branch, commit, at: nowIso() }; binding.updatedAt = nowIso(); });
    record("github.source.fetched", { bindingId: binding.id, repositoryId, githubRepositoryId: binding.githubRepositoryId, branch, commit });
    return { branch, commit };
  }

  /**
   * Import selected repositories of an installation into a Studio workspace: confirm the installation and its repository list
   * with GitHub first, refuse any ID it does not list, clone each into a managed clone through the controller's transport,
   * register it, and bind it by host, App, installation, numeric repository ID and workspace.
   */
  async function importRepositories(input: Record<string, unknown>, actor: Actor | undefined) {
    const by = person(actor);
    const connectionId = typeof input.connectionId === "string" ? input.connectionId : "";
    const app = connection(connectionId);
    const projectId = typeof input.projectId === "string" && input.projectId ? input.projectId : undefined;
    const projectWorkspace = projectId ? d.projectWorkspace?.(projectId) : undefined;
    if (projectId && !projectWorkspace) throw new GitHubAccessError("unknown project", 404);
    const studioWorkspaceId = typeof input.studioWorkspaceId === "string" && input.studioWorkspaceId ? input.studioWorkspaceId : projectWorkspace ?? DEFAULT_STUDIO_WORKSPACE_ID;
    if (d.workspaceExists ? !d.workspaceExists(studioWorkspaceId) : studioWorkspaceId !== DEFAULT_STUDIO_WORKSPACE_ID) throw new GitHubAccessError("unknown Studio workspace", 404);
    if (projectWorkspace && projectWorkspace !== studioWorkspaceId) throw new GitHubAccessError("that project belongs to another Studio workspace", 400);
    const ids = Array.isArray(input.githubRepositoryIds) ? input.githubRepositoryIds.map(positive) : [];
    if (!ids.length || ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw new GitHubAccessError("Choose at least one repository to import", 400);
    const installation = await verifyInstallation(connectionId, input.installationId, { by });
    if (installation.state !== "active") throw new GitHubAccessError(installation.detail ?? "the installation is not active");
    if (missingPermissions(installation.permissions, OPERATION_PERMISSIONS.fetch).length) throw new GitHubAccessError("the installation does not grant Contents read, which importing needs");
    const unknown = ids.filter(id => !installation.repositories.some(r => r.id === id));
    if (unknown.length) throw new GitHubAccessError(`repository ${unknown.join(", ")} is not part of this GitHub App installation`);
    const out: RepositoryBinding[] = [];
    for (const githubRepositoryId of ids) {
      const repo = installation.repositories.find(r => r.id === githubRepositoryId)!;
      const existing = bindingsOf(b => b.githubRepositoryId === githubRepositoryId && b.host === app.host && b.studioWorkspaceId === studioWorkspaceId && b.state === "bound")[0];
      if (existing) {
        // importing an already bound repository from a project adds it to that project
        if (projectId) await d.registerRepository(managedPath(app.host, githubRepositoryId), undefined, projectId);
        out.push(existing); continue;
      }
      // the default branch, the canonical name and the identity come from GitHub by ID, never from a request body
      const meta = await broker.asInstallation({ connectionId, installationId: installation.installationId, operation: "read", repositoryIds: [githubRepositoryId] }, `/repositories/${githubRepositoryId}`);
      if (!meta.ok) throw new GitHubAccessError(`could not read ${repo.owner}/${repo.name} from GitHub (HTTP ${meta.status})`, meta.status === 404 ? 404 : 502);
      const data = await meta.json() as { id?: number; name?: string; owner?: { login?: string }; default_branch?: string };
      if (tenant && data.owner?.login?.toLowerCase() !== tenant.owner) throw new GitHubAccessError("Repository outside the tenant organization", 403);
      const defaultBranch = data.default_branch;
      if (data.id !== githubRepositoryId || !defaultBranch) throw new Error("GitHub returned a different repository, or one with no default branch");
      const path = managedPath(app.host, githubRepositoryId);
      const fresh = !existsSync(path);
      try {
        if (fresh) {
          ensureDir(path);
          for (const args of [["init", "--quiet", "-b", defaultBranch], ["remote", "add", "origin", remoteUrl(app.host, repo.owner, repo.name)]]) {
            const done = await git(path, ...args);
            if (done.code) throw new Error(`could not prepare the managed clone: ${done.stderr.trim()}`);
          }
        }
        const binding: RepositoryBinding = { id: newId("BIND"), studioWorkspaceId, repositoryId: "", connectionId, installationId: installation.installationId,
          host: app.host, githubRepositoryId, owner: data.owner?.login ?? repo.owner, name: data.name ?? repo.name, defaultBranch,
          state: "bound", boundAt: nowIso(), boundBy: by, updatedAt: nowIso() };
        // register first (so fetchSource has a repository), but the binding becomes usable only once the source is fetched
        const studioRepo = await d.registerRepository(path, `${binding.owner}/${binding.name}`, projectId);
        binding.repositoryId = studioRepo.id;
        d.store.mutate(st => { st.repositoryBindings[binding.id] = binding; });
        try {
          await fetchSource(studioRepo.id, defaultBranch, studioWorkspaceId);
          const checkout = await git(path, "checkout", "--quiet", "-B", defaultBranch, `refs/remotes/origin/${defaultBranch}`);
          if (checkout.code) throw new Error(`could not check out ${defaultBranch}: ${checkout.stderr.trim()}`);
        } catch (e) {
          d.store.mutate(st => {
            delete st.repositoryBindings[binding.id];
            // a repository this import registered goes again, with its project memberships, so a failed import leaves nothing behind
            if (fresh) {
              delete st.repositories[studioRepo.id]; delete st.profiles[studioRepo.id];
              for (const project of Object.values(st.projects ?? {})) {
                if (project.repositoryIds.includes(studioRepo.id)) { project.repositoryIds = project.repositoryIds.filter(id => id !== studioRepo.id); project.revision += 1; }
              }
            }
          });
          throw e;
        }
        record("github.repository.bound", { bindingId: binding.id, repositoryId: studioRepo.id, studioWorkspaceId, connectionId,
          installationId: installation.installationId, githubRepositoryId, owner: binding.owner, name: binding.name, commit: binding.fetched?.commit }, by);
        out.push(binding);
      } catch (e) {
        if (fresh && !Object.values(s().repositories).some(r => r.path === path)) rmSync(path, { recursive: true, force: true });
        throw e;
      }
    }
    return out;
  }

  /**
   * Stop using a binding. The managed clone and its Studio repository stay (past work refers to them), but new planning and
   * delivery for it are refused until it is imported again: it never falls back to the legacy token. GitHub is not touched.
   */
  function unbind(bindingId: string, actor: Actor | undefined) {
    const by = person(actor);
    const binding = s().repositoryBindings[bindingId];
    if (!binding) throw new GitHubAccessError("Unknown binding", 404);
    d.store.mutate(() => Object.assign(binding, { state: "revoked", reason: "Unbound in Studio. Import it again from Settings → Connections to work on it.", updatedAt: nowIso() }));
    broker.purge({ repositoryId: binding.githubRepositoryId });
    record("github.repository.unbound", { bindingId, repositoryId: binding.repositoryId, githubRepositoryId: binding.githubRepositoryId }, by);
    return binding;
  }

  /**
   * Whether a GitHub repository is reached through an App installation Studio knows (bound, or listed by an active installation).
   * Legacy token delivery refuses those: an App-managed repository is delivered through its binding or not at all.
   */
  function coveredByApp(host: string, owner: string, name: string) {
    const same = (o: string, n: string) => o.toLowerCase() === owner.toLowerCase() && n.toLowerCase() === name.toLowerCase();
    const active = (connectionId: string) => s().githubApps[connectionId]?.state === "active" && s().githubApps[connectionId]?.host === host;
    return bindingsOf(b => b.state !== "revoked" && active(b.connectionId)).some(b => same(b.owner, b.name)) ||
      Object.values(s().githubInstallations).some(i => i.state === "active" && active(i.connectionId) && i.repositories.some(r => same(r.owner, r.name)));
  }

  return { broker, view, register, setSecret, addInstallation, verifyInstallation, refresh, revoke, importRepositories, unbind,
    bindingFor, requireBinding, fetchSource, coveredByApp, runner, now };
}
export type GitHubService = ReturnType<typeof createGitHubService>;
