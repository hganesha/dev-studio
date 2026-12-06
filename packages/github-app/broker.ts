import { appJwt } from "./jwt.ts";
import { OPERATION_PERMISSIONS, type GitHubOperationKind } from "./permissions.ts";

export type Fetcher = typeof fetch;

/** What the broker needs from a connection at the moment it signs. The key is read from the secret store per use, never kept. */
export interface AppCredentials { connectionId: string; host: string; apiBase: string; appId: number; keyGeneration: number; privateKey: () => string }

/** One operation's credential request: which installation, which repositories, and the operation (which fixes the permissions). */
export interface TokenScope { connectionId: string; installationId: number; operation: GitHubOperationKind; repositoryIds?: number[] }

/**
 * An installation token is opaque. GitHub is rolling out a longer, stateless format, so the App path accepts any header-safe
 * visible ASCII up to 16 KiB and never applies the legacy PAT predicate (docs/github-integration-plan.md §3, credential handling).
 */
export const INSTALLATION_TOKEN = /^[\x21-\x7e]{16,16384}$/;

/** Mint a fresh token once less than this is left (GitHub issues them for an hour). */
export const REFRESH_MARGIN_MS = 5 * 60_000;
const API_VERSION = "2026-03-10";

interface Cached { token: string; expiresAt: number; connectionId: string; installationId: number; repositoryIds: number[] }

/** A plain error with an HTTP status for the routes; its message never carries a credential. */
export class GitHubAccessError extends Error {
  constructor(message: string, readonly status = 403) { super(message); }
}

/**
 * The credential broker (docs/github-integration-plan.md §3). It signs a short-lived App JWT with the connection's private key
 * and exchanges it for an installation token scoped to one operation's permissions and the exact repository IDs. Tokens are
 * cached by host, App, key generation, installation, repositories and permissions until shortly before GitHub's expiry;
 * concurrent requests for the same scope share one mint. Tokens stay in this process: they are handed to the controller's own
 * Git transport (as an environment-only header) and REST calls, and to nothing else.
 */
export class CredentialBroker {
  private cache = new Map<string, Cached>();
  private pending = new Map<string, Promise<Cached>>();
  /** Every token this process has held, for scrubbing anything that leaves it (bounded). */
  private seen: string[] = [];
  /** How many tokens were minted (tests and the Connections view read it). */
  minted = 0;

  constructor(private credentials: (connectionId: string) => AppCredentials, private fetcher: Fetcher = fetch, private now: () => number = Date.now) {}

  /** A token for this scope, from the cache while it has more than the refresh margin left. */
  async token(scope: TokenScope): Promise<string> {
    const app = this.credentials(scope.connectionId);
    const repositoryIds = [...new Set(scope.repositoryIds ?? [])].sort((a, b) => a - b);
    if (scope.operation !== "inventory" && !repositoryIds.length) throw new GitHubAccessError("a repository-scoped GitHub operation needs a repository");
    if (repositoryIds.some(id => !Number.isSafeInteger(id) || id < 1)) throw new GitHubAccessError("invalid GitHub repository ID", 400);
    const permissions = OPERATION_PERMISSIONS[scope.operation];
    // wave3-B1: a merge or ready-for-review credential is its own, never one minted for a push or a draft with the same grant
    const own = scope.operation === "merge" || scope.operation === "ready-for-review" ? [scope.operation] : [];
    const key = JSON.stringify([app.host, app.appId, app.keyGeneration, scope.installationId, repositoryIds, permissions, ...own]);
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt - this.now() > REFRESH_MARGIN_MS) return hit.token;
    let mint = this.pending.get(key);
    if (!mint) {
      mint = this.mint(app, scope.installationId, repositoryIds, permissions).finally(() => this.pending.delete(key));
      this.pending.set(key, mint);
    }
    const fresh = await mint;
    this.cache.set(key, fresh);
    return fresh.token;
  }

  private async mint(app: AppCredentials, installationId: number, repositoryIds: number[], permissions: Record<string, string>): Promise<Cached> {
    const body = { ...(repositoryIds.length && { repository_ids: repositoryIds }), permissions };
    const response = await this.request(`${app.apiBase}/app/installations/${installationId}/access_tokens`, { method: "POST", bearer: appJwt(app.appId, app.privateKey(), this.now()), body });
    if (response.status === 404) throw new GitHubAccessError("the GitHub App installation was not found; it may have been removed", 404);
    if (response.status === 403) throw new GitHubAccessError("GitHub refused a credential for this installation; it may be suspended or lack the permission");
    if (response.status === 422) throw new GitHubAccessError("the repository is not part of the GitHub App installation");
    if (response.status === 401) throw new GitHubAccessError("GitHub did not accept the App's signature; check the App ID and private key", 401);
    if (!response.ok) throw new Error(`could not get a GitHub installation credential (HTTP ${response.status})`);
    const data = await response.json() as { token?: unknown; expires_at?: unknown; permissions?: Record<string, string> };
    const expiresAt = typeof data.expires_at === "string" ? Date.parse(data.expires_at) : NaN;
    if (typeof data.token !== "string" || !INSTALLATION_TOKEN.test(data.token) || !Number.isFinite(expiresAt)) throw new Error("GitHub returned an unusable installation credential");
    const short = Object.entries(permissions).filter(([name, level]) => data.permissions && data.permissions[name] !== level && !(level === "read" && data.permissions[name] === "write"));
    if (data.permissions && short.length) throw new GitHubAccessError(`the installation does not grant ${short.map(([n, l]) => `${n}:${l}`).join(", ")}`);
    this.minted++;
    this.remember(data.token);
    return { token: data.token, expiresAt, connectionId: app.connectionId, installationId, repositoryIds };
  }

  /** Forget cached tokens: for a connection, one installation, or every token that can reach a repository. */
  purge(filter: { connectionId?: string; installationId?: number; repositoryId?: number } = {}) {
    for (const [key, entry] of this.cache) {
      if (filter.connectionId && entry.connectionId !== filter.connectionId) continue;
      if (filter.installationId && entry.installationId !== filter.installationId) continue;
      if (filter.repositoryId && entry.repositoryIds.length && !entry.repositoryIds.includes(filter.repositoryId)) continue;
      this.cache.delete(key);
    }
  }

  /** How many tokens are cached now (tests and the Connections view). */
  get cached() { return this.cache.size; }

  /** Every credential this process has held recently: tokens and, while one is being used, nothing else. For scrubbing. */
  secrets(): string[] { return [...this.seen]; }
  private remember(token: string) { this.seen.push(token); if (this.seen.length > 256) this.seen.shift(); }

  /** A GET or POST as the App itself (JWT): installation metadata. */
  async asApp(connectionId: string, path: string) {
    const app = this.credentials(connectionId);
    return this.request(`${app.apiBase}${path}`, { bearer: appJwt(app.appId, app.privateKey(), this.now()) });
  }

  /** A REST call with an installation token for this scope. */
  async asInstallation(scope: TokenScope, path: string, init: { method?: string; body?: object } = {}) {
    const app = this.credentials(scope.connectionId);
    return this.request(`${app.apiBase}${path}`, { ...init, bearer: await this.token(scope) });
  }

  /**
   * wave3-B1: one GraphQL request with an installation token for this scope. GitHub.com serves GraphQL at `/graphql` on the API
   * host; GitHub Enterprise Server at `/api/graphql` beside `/api/v3`.
   */
  async graphql(scope: TokenScope, query: string, variables: Record<string, unknown>) {
    const app = this.credentials(scope.connectionId);
    const url = app.apiBase.endsWith("/api/v3") ? `${app.apiBase.slice(0, -3)}graphql` : `${app.apiBase}/graphql`;
    return this.request(url, { method: "POST", bearer: await this.token(scope), body: { query, variables } });
  }

  /**
   * wave2-B1: a bounded download that GitHub answers with a redirect to a signed address (a job log). The installation credential
   * goes to the API host only; the signed address is fetched without it, over HTTPS, and at most `maxBytes` of the end are kept.
   * Undefined when GitHub has nothing to download.
   */
  async download(scope: TokenScope, path: string, maxBytes = 256 * 1024): Promise<string | undefined> {
    const app = this.credentials(scope.connectionId);
    const first = await this.fetcher(`${app.apiBase}${path}`, { redirect: "manual", signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${await this.token(scope)}`, "x-github-api-version": API_VERSION } });
    let response = first;
    if (first.status >= 300 && first.status < 400) {
      const location = first.headers.get("location");
      if (!location || !/^https:\/\//.test(location)) return undefined;
      response = await this.fetcher(location, { redirect: "error", signal: AbortSignal.timeout(15_000) });
    }
    if (!response.ok || !response.body) return undefined;
    // keep the tail (where a job's failure is), and stop reading a very large log after 16 MiB
    const chunks: Buffer[] = [];
    let kept = 0, read = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      chunks.push(chunk); kept += chunk.length; read += chunk.length;
      while (kept - chunks[0].length >= maxBytes) kept -= chunks.shift()!.length;
      if (read > 16 * 1024 * 1024) { await reader.cancel(); break; }
    }
    const all = Buffer.concat(chunks);
    return all.subarray(Math.max(0, all.length - maxBytes)).toString("utf8");
  }

  private request(url: string, init: { method?: string; bearer: string; body?: object }) {
    return this.fetcher(url, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${init.bearer}`, "x-github-api-version": API_VERSION,
        ...(init.body ? { "content-type": "application/json" } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
  }
}
