import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { GitHubOperation, Repository } from "../contracts/index.ts";
import { checkedGit, ensureDir, git } from "../common/fsutil.ts";
import { nowIso } from "../common/canonical.ts";
import type { OperationalStore } from "../persistence/store.ts";
import type { EventLedger } from "../evidence-ledger/ledger.ts";
import { DELIVERY_BRANCH, repositoryCoordinates, type PublishedPullRequest, type PullRequestPublisher, type PullRequestRollback,
  type PullRequestTarget } from "../integration-engine/github.ts";
import { GitHubAccessError } from "./broker.ts";
import { gitTransport, remoteUrl } from "./transport.ts";
import type { GitHubService } from "./service.ts";

type PushRequest = Parameters<NonNullable<PullRequestPublisher["push"]>>[0];
type PublishRequest = Parameters<PullRequestPublisher["publish"]>[0];

/** The text a Studio draft carries; a draft is recognised as Studio's own for a head by the commit it names. */
const draftBody = (head: string) => `Dev Studio validated commit \`${head}\`. Review the diff and run your repository checks before merging.`;

/**
 * App-backed draft pull-request delivery for bound repositories (docs/github-integration-plan.md §4, Phase 2), behind the
 * existing publisher interface. Every external write is journalled under an idempotency key before it runs and settled after;
 * a retry after a crash reconciles the journal against GitHub (the branch tip, the open drafts) and reaches the same outcome
 * without a second push or a second draft. A branch that is neither where Studio left it nor where Studio expects it blocks
 * retry and undo with a visible reason. Undo uses a Git ref lease on the exact published head.
 */
export class GitHubAppPublisher implements PullRequestPublisher {
  private locks = new Map<string, Promise<unknown>>();

  constructor(private svc: GitHubService, private store: OperationalStore, private ledger: EventLedger, private dataDir: string) {}

  /** Mutations of one bound repository and ref run one at a time. */
  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const before = this.locks.get(key) ?? Promise.resolve();
    const next = before.catch(() => undefined).then(fn);
    this.locks.set(key, next.finally(() => { if (this.locks.get(key) === next) this.locks.delete(key); }).catch(() => undefined));
    return next;
  }

  // ───────── the journal ─────────

  private begin(op: Omit<GitHubOperation, "state" | "attempts" | "createdAt" | "updatedAt">): GitHubOperation {
    return this.store.mutate(s => {
      const entry = s.githubOperations[op.key] ?? { ...op, state: "intended" as const, attempts: 0, createdAt: nowIso(), updatedAt: nowIso() };
      if (entry.state !== "succeeded") entry.state = "intended";
      entry.attempts++;
      entry.updatedAt = nowIso();
      s.githubOperations[op.key] = entry;
      return entry;
    });
  }
  private settle(entry: GitHubOperation, state: GitHubOperation["state"], extra: Partial<Pick<GitHubOperation, "outcome" | "detail">> = {}) {
    this.store.mutate(() => Object.assign(entry, { state, updatedAt: nowIso() }, extra));
    if (state === "blocked") this.ledger.emitEvent({ eventType: "github.operation.blocked", initiativeId: "-",
      // the Studio repository scopes the event: only those who can see the repository read why its delivery stopped
      payload: { key: entry.key, kind: entry.kind, bindingId: entry.bindingId, repositoryId: this.store.state.repositoryBindings[entry.bindingId]?.repositoryId,
        branch: entry.branch, head: entry.head, detail: entry.detail } });
  }
  private blocked(entry: GitHubOperation, detail: string): never {
    this.settle(entry, "blocked", { detail });
    throw new GitHubAccessError(detail, 409);
  }

  // ───────── targets ─────────

  /** The target for a bound Studio repository, read from GitHub by numeric ID (renames and a new default branch are followed). */
  async targetFor(repositoryId: string, studioWorkspaceId?: string): Promise<PullRequestTarget> {
    const { binding, app } = this.svc.requireBinding(repositoryId, studioWorkspaceId);
    const response = await this.svc.broker.asInstallation({ connectionId: app.id, installationId: binding.installationId, operation: "read",
      repositoryIds: [binding.githubRepositoryId] }, `/repositories/${binding.githubRepositoryId}`);
    if (response.status === 404) throw new GitHubAccessError("GitHub no longer lets the App installation reach this repository; refresh the connection");
    if (!response.ok) throw new Error(`cannot read GitHub repository (HTTP ${response.status})`);
    const data = await response.json() as { id?: number; name?: string; owner?: { login?: string }; default_branch?: string };
    if (data.id !== binding.githubRepositoryId) throw new GitHubAccessError("GitHub returned a different repository than the one bound");
    if (!data.default_branch || (await git(this.dataDir, "check-ref-format", `refs/heads/${data.default_branch}`)).code) throw new Error("GitHub repository returned an invalid default branch");
    if (data.name && data.owner?.login && (data.name !== binding.name || data.owner.login !== binding.owner || data.default_branch !== binding.defaultBranch)) {
      this.store.mutate(() => Object.assign(binding, { owner: data.owner!.login, name: data.name, defaultBranch: data.default_branch, updatedAt: nowIso() }));
    }
    return { owner: binding.owner, repository: binding.name, base: data.default_branch, via: "app", bindingId: binding.id, githubRepositoryId: binding.githubRepositoryId,
      studioWorkspaceId: binding.studioWorkspaceId };
  }

  async target(repositoryPath: string, context?: { studioWorkspaceId?: string }) {
    const repo = Object.values(this.store.state.repositories).find(r => r.path === repositoryPath);
    if (!repo) throw new GitHubAccessError("this folder is not a Studio repository");
    return this.targetFor(repo.id, context?.studioWorkspaceId);
  }

  /**
   * Re-check a stored target before a write. The binding named must still be the active binding of its repository, and the
   * repository ID must match it; owner and name are taken from the binding, never from the target, so editing a stored target
   * or a request cannot point a write at another repository.
   */
  private resolve(target: PullRequestTarget, branch: string) {
    if (target.base === branch || !DELIVERY_BRANCH.test(branch)) throw new Error("pull requests must use a Dev Studio delivery branch");
    const named = target.bindingId ? this.store.state.repositoryBindings[target.bindingId] : undefined;
    if (!named) throw new GitHubAccessError("this delivery names no GitHub binding Studio knows");
    // the task's workspace was checked when the target was resolved; a target from before that was recorded is the default's
    const { binding, app } = this.svc.requireBinding(named.repositoryId, target.studioWorkspaceId);
    if (binding.id !== named.id || binding.githubRepositoryId !== target.githubRepositoryId) {
      throw new GitHubAccessError("the delivery target does not match the repository bound in Studio");
    }
    const scope = (operation: "push" | "pull-request") => ({ connectionId: app.id, installationId: binding.installationId, operation, repositoryIds: [binding.githubRepositoryId] });
    return { binding, app, url: remoteUrl(app.host, binding.owner, binding.name), api: `/repos/${encodeURIComponent(binding.owner)}/${encodeURIComponent(binding.name)}`, scope };
  }

  private async remoteHead(transport: ReturnType<typeof gitTransport>, cwd: string, url: string, branch: string) {
    const found = await transport(cwd, ["ls-remote", "--exit-code", url, `refs/heads/${branch}`]);
    if (found.code !== 0 && found.code !== 2) throw new Error("could not read the GitHub delivery branch");
    const sha = found.stdout.trim().split("\t")[0];
    return found.code === 2 || !sha ? undefined : sha;
  }

  // ───────── push ─────────

  async push({ checkout, target, branch, head, expected }: PushRequest) {
    const r = this.resolve(target, branch);
    return this.serial(`${r.binding.id}:${branch}`, async () => {
      const entry = this.begin({ key: `push:${r.binding.id}:${branch}:${head}`, kind: "push", bindingId: r.binding.id,
        githubRepositoryId: r.binding.githubRepositoryId, branch, head, expected });
      const transport = gitTransport(this.svc.runner, r.app.host, await this.svc.broker.token(r.scope("push")));
      const current = await this.remoteHead(transport, checkout, r.url, branch);
      if (current === head) return this.settle(entry, "succeeded", { detail: "the validated head is on GitHub" });
      if (current !== expected) {
        this.blocked(entry, current
          ? `The delivery branch ${branch} on GitHub moved to ${current.slice(0, 12)}, which Studio did not publish, so Studio stopped instead of overwriting it.`
          : `The delivery branch ${branch} is gone from GitHub, but Studio expected it at ${expected!.slice(0, 12)}, so Studio stopped.`);
      }
      if (expected) await checkedGit(checkout, "merge-base", "--is-ancestor", expected, head);
      const ref = `refs/heads/${branch}`;
      const pushed = await transport(checkout, ["push", "--quiet", `--force-with-lease=${ref}:${expected ?? ""}`, r.url, `${head}:${ref}`]);
      if (pushed.code) {
        // the outcome is unknown: read the branch again before deciding (the push may have landed, or someone may have moved it)
        const after = await this.remoteHead(transport, checkout, r.url, branch).catch(() => "unknown");
        if (after === head) return this.settle(entry, "succeeded", { detail: "the validated head is on GitHub" });
        if (after !== expected && after !== "unknown") this.blocked(entry, `The delivery branch ${branch} on GitHub moved to ${after ? after.slice(0, 12) : "nothing"} while Studio was publishing, so Studio stopped.`);
        throw new Error("GitHub branch publication failed; try again");
      }
      this.settle(entry, "succeeded", { detail: "pushed the validated head" });
    });
  }

  // ───────── the draft pull request ─────────

  async publish(request: PublishRequest): Promise<PublishedPullRequest> {
    await this.push(request);
    const { target, branch, head, title } = request;
    const r = this.resolve(target, branch);
    return this.serial(`${r.binding.id}:${branch}`, async () => {
      const key = `pull-request:${r.binding.id}:${branch}:${head}`;
      // an earlier attempt whose outcome Studio never learned (a crash, a lost reply) may have opened the draft
      const prior = this.store.state.githubOperations[key];
      const wasIntended = !!prior && prior.state !== "succeeded";
      const entry = this.begin({ key, kind: "pull-request.create", bindingId: r.binding.id, githubRepositoryId: r.binding.githubRepositoryId, branch, head });
      const scope = r.scope("pull-request");
      const query = new URLSearchParams({ state: "open", head: `${r.binding.owner}:${branch}`, base: target.base });
      type Pull = { number?: number; node_id?: string; html_url?: string; body?: string | null; head?: { ref?: string; sha?: string; repo?: { id?: number } } };
      const existing = async () => {
        const response = await this.svc.broker.asInstallation(scope, `${r.api}/pulls?${query}`);
        if (!response.ok) throw new Error(`could not list existing pull requests (HTTP ${response.status})`);
        return (await response.json() as Pull[]).find(p => p.head?.ref === branch && (p.head?.repo?.id === undefined || p.head.repo.id === r.binding.githubRepositoryId));
      };
      let pull = await existing();
      let created = false;
      if (pull) {
        // reuse only a draft whose head Studio can confirm; one we opened before a crash is recognised by the commit it names
        // the branch was just confirmed at the validated head; GitHub updates a pull request's head a little later, so Studio's own
        // previous head there is that lag, not someone else's commit
        if (pull.head?.sha && pull.head.sha !== head && pull.head.sha !== request.expected) this.blocked(entry, `Pull request #${pull.number} for ${branch} points at ${pull.head.sha.slice(0, 12)}, not the validated head, so Studio did not adopt it.`);
        created = (entry.state === "succeeded" && !!entry.outcome?.created) || (wasIntended && (pull.body ?? "").includes(`\`${head}\``));
      } else {
        const response = await this.svc.broker.asInstallation(scope, `${r.api}/pulls`, { body: { title: title.slice(0, 200), head: branch, base: target.base, draft: true, body: draftBody(head) } });
        if (response.status === 422) {
          pull = await existing(); // another request created it: reconcile with GitHub before going on
          created = wasIntended && !!pull && (pull.body ?? "").includes(`\`${head}\``);
        } else if (!response.ok) {
          // a 4xx is a refusal; a 5xx is an unknown outcome, so the entry stays intended and the retry looks on GitHub first
          if (response.status < 500) this.settle(entry, "failed", { detail: `GitHub refused the draft pull request (HTTP ${response.status})` });
          throw new Error(`could not create draft pull request (HTTP ${response.status})`);
        } else { pull = await response.json() as Pull; created = true; }
      }
      if (!pull?.number || !Number.isSafeInteger(pull.number) || pull.number < 1) throw new Error("GitHub returned no valid pull request");
      const url = `https://${r.app.host}/${r.binding.owner}/${r.binding.name}/pull/${pull.number}`;
      const outcome = { number: pull.number, url, created, ...(pull.node_id && { nodeId: pull.node_id }) };
      this.settle(entry, "succeeded", { outcome, detail: created ? "opened a draft pull request" : "reused the open draft pull request" });
      return outcome;
    });
  }

  // ───────── undo ─────────

  async rollback({ target, branch, head, number, previous, created }: PullRequestRollback) {
    const r = this.resolve(target, branch);
    return this.serial(`${r.binding.id}:${branch}`, async () => {
      const scratch = mkdtempSync(join(ensureDir(join(this.dataDir, "github", "scratch")), "undo-"));
      try {
        await checkedGit(scratch, "init", "--quiet");
        const transport = gitTransport(this.svc.runner, r.app.host, await this.svc.broker.token(r.scope("push")));
        const entry = this.begin({ key: `undo:${r.binding.id}:${branch}:${head}`, kind: previous ? "ref.restore" : "ref.delete", bindingId: r.binding.id,
          githubRepositoryId: r.binding.githubRepositoryId, branch, head, expected: previous });
        const current = await this.remoteHead(transport, scratch, r.url, branch);
        if (current === undefined && previous) this.blocked(entry, "The delivery branch is gone from GitHub, so it was not restored.");
        if (current !== undefined && current !== head && current !== previous) {
          this.blocked(entry, `The delivery branch ${branch} on GitHub moved to ${current.slice(0, 12)} after Studio published ${head.slice(0, 12)}, so Studio left it and its pull request alone.`);
        }
        const scope = r.scope("pull-request");
        if (number && previous && created === undefined) {
          const found = await this.svc.broker.asInstallation(scope, `${r.api}/pulls/${number}`);
          if (found.ok) created = ((await found.json() as { body?: string }).body ?? "").includes(`\`${head}\``);
        }
        // close the draft first, so a half-undone delivery never leaves an open request pointing at a deleted branch
        if (number && (!previous || created)) {
          const close = this.begin({ key: `close:${r.binding.id}:${number}:${head}`, kind: "pull-request.close", bindingId: r.binding.id,
            githubRepositoryId: r.binding.githubRepositoryId, branch, head });
          const closed = await this.svc.broker.asInstallation(scope, `${r.api}/pulls/${number}`, { method: "PATCH", body: { state: "closed" } });
          if (!closed.ok) { this.settle(close, "failed", { detail: `HTTP ${closed.status}` }); throw new Error(`could not close draft pull request #${number} (HTTP ${closed.status})`); }
          this.settle(close, "succeeded", { outcome: { number } });
        }
        if (current === undefined || current === previous) return this.settle(entry, "succeeded", { detail: "the branch was already as it was" });
        const ref = `refs/heads/${branch}`;
        if (previous) {
          const fetched = await transport(scratch, ["fetch", "--quiet", "--no-tags", r.url, previous]);
          if (fetched.code) throw new Error("could not fetch the branch's earlier commit to restore it");
        }
        // the lease names the exact published head, so a push by anyone else in the meantime makes Git refuse
        const moved = await transport(scratch, ["push", "--quiet", `--force-with-lease=${ref}:${head}`, r.url, previous ? `${previous}:${ref}` : `:${ref}`]);
        if (moved.code) {
          const after = await this.remoteHead(transport, scratch, r.url, branch).catch(() => "unknown");
          if (after === previous) return this.settle(entry, "succeeded", { detail: "the branch is back where it was" });
          if (after !== head && after !== "unknown") this.blocked(entry, `The delivery branch ${branch} on GitHub moved to ${after ? after.slice(0, 12) : "nothing"} during the undo, so Studio left it alone.`);
          throw new Error(`could not ${previous ? "restore" : "delete"} the delivery branch`);
        }
        this.settle(entry, "succeeded", { detail: previous ? "restored the branch" : "deleted the branch" });
      } finally { rmSync(scratch, { recursive: true, force: true }); }
    });
  }
}

/**
 * The publisher the integration engine uses. A bound repository goes through its GitHub App binding (and is refused if that
 * binding is not usable: it never falls back to the token). An unbound repository uses "Legacy token delivery"
 * (DEVSTUDIO_GITHUB_TOKEN), except one the App manages: naming an App-managed repository in an origin URL does not reach it.
 */
export class RoutingPublisher implements PullRequestPublisher {
  constructor(private app: GitHubAppPublisher, private legacy: PullRequestPublisher, private svc: GitHubService, private repositories: () => Record<string, Repository>) {}

  private viaApp(target: PullRequestTarget) { return target.via === "app" || !!target.bindingId; }

  async target(repositoryPath: string, context?: { studioWorkspaceId?: string }): Promise<PullRequestTarget> {
    const repo = Object.values(this.repositories()).find(r => r.path === repositoryPath);
    if (repo && this.svc.bindingFor(repo.id)) return this.app.targetFor(repo.id, context?.studioWorkspaceId);
    const origin = await git(repositoryPath, "config", "--local", "--get", "remote.origin.url");
    let coordinates: { owner: string; repository: string } | undefined;
    try { coordinates = origin.code ? undefined : repositoryCoordinates(origin.stdout.trim()); } catch { coordinates = undefined; }
    if (coordinates && this.svc.coveredByApp("github.com", coordinates.owner, coordinates.repository)) {
      throw new GitHubAccessError(`${coordinates.owner}/${coordinates.repository} is managed by the GitHub App, but this Studio repository is not bound to it. Import it from Settings → Connections.`);
    }
    // the desktop publisher picks the selected personal GitHub CLI account, else the server token; the target says which
    const target = await this.legacy.target(repositoryPath);
    return { ...target, via: target.personalGitHub ? "personal-github" : "legacy-token" };
  }
  async push(request: PushRequest) {
    if (this.viaApp(request.target)) return this.app.push(request);
    if (!this.legacy.push) return; // publish does both
    return this.legacy.push(request);
  }
  publish(request: PublishRequest) { return this.viaApp(request.target) ? this.app.publish(request) : this.legacy.publish(request); }
  async rollback(request: PullRequestRollback) {
    if (this.viaApp(request.target)) return this.app.rollback(request);
    if (!this.legacy.rollback) throw new Error("the pull-request publisher cannot undo a delivery");
    return this.legacy.rollback(request);
  }
}
