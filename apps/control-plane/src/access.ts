import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { FastifyInstance, FastifyRequest } from "fastify";

const roles = ["viewer", "operator", "approver", "admin", "runner"] as const;
type Role = typeof roles[number];
/**
 * `workspaces` are the Studio workspaces (control-plane scope, not execution checkouts) the identity may see and act in;
 * "*" means all. Left out, it is the default workspace only, which holds everything made before workspaces existed.
 * `projects`, when given, narrows that further to those projects. An admin sees every workspace.
 */
export interface Identity { id: string; role: Role; runnerId?: string; poolId?: string; workspaces?: string[]; projects?: string[] }
interface Credential { identity: Identity; digest?: Buffer; oidcSubject?: string }
export interface AccessConfig {
  origin?: string;
  credentials: Credential[];
  sessions?: { handles(request: FastifyRequest): boolean; authenticate(request: FastifyRequest): Identity | undefined };
}

declare module "fastify" {
  interface FastifyRequest { studioIdentity?: Identity; studioBrowserSession?: boolean }
}

const hash = (value: string) => createHash("sha256").update(value).digest();
const isLoopback = (host: string) => /^(?:localhost|::1|127(?:\.\d{1,3}){3})$/.test(host);

export function loadAccessConfig(host: string, env: NodeJS.ProcessEnv = process.env): AccessConfig | undefined {
  const file = env.DEVSTUDIO_AUTH_FILE;
  if (!file) {
    if (!isLoopback(host)) throw new Error("non-loopback control plane requires DEVSTUDIO_AUTH_FILE");
    return undefined;
  }
  const origin = env.DEVSTUDIO_PUBLIC_ORIGIN;
  if (origin) {
    const url = new URL(origin);
    if (url.origin !== origin || url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname.replace(/^\[|\]$/g, "")))) {
      throw new Error("DEVSTUDIO_PUBLIC_ORIGIN must be an HTTPS origin, or an HTTP loopback origin");
    }
  } else if (!isLoopback(host)) {
    throw new Error("non-loopback control plane requires DEVSTUDIO_PUBLIC_ORIGIN behind a TLS reverse proxy");
  }
  return parseCredentials(JSON.parse(readFileSync(file, "utf8")), origin);
}

export function parseCredentials(config: unknown, origin?: string): AccessConfig {
  if (!Array.isArray(config) || !config.length) throw new Error("auth configuration requires an array of identities");
  const ids = new Set<string>(), tokens = new Set<string>(), subjects = new Set<string>(), runners = new Set<string>();
  const credentials = config.map(value => {
    const { id, role, runnerId, token, oidcSubject, workspaces, projects } = value ?? {};
    const poolId = value?.poolId;
    if (poolId !== undefined && (role !== "runner" || typeof poolId !== "string" || poolId === "local" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(poolId))) {
      throw new Error("invalid runner pool assignment");
    }
    const scopeList = (list: unknown) => list === undefined || Array.isArray(list) && list.length > 0 && list.length <= 256 &&
      list.every(entry => typeof entry === "string" && /^(?:\*|[a-zA-Z0-9_.-]{1,64})$/.test(entry));
    if (typeof id !== "string" || !/^[a-zA-Z0-9_.@-]{1,128}$/.test(id) || ids.has(id) || !scopeList(workspaces) || !scopeList(projects) ||
        !roles.includes(role) || (oidcSubject === undefined && token === undefined) ||
        (token !== undefined && (typeof token !== "string" || !/^[a-zA-Z0-9._~+/-]{32,256}$/.test(token) || tokens.has(token))) ||
        (oidcSubject !== undefined && (role === "runner" || typeof oidcSubject !== "string" || !oidcSubject || oidcSubject.length > 255 || subjects.has(oidcSubject))) ||
        (role === "runner" ? typeof runnerId !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(runnerId) || runners.has(runnerId) : runnerId !== undefined)) {
      throw new Error("invalid or duplicate control-plane identity, token, role or runner assignment");
    }
    ids.add(id);
    if (token) tokens.add(token);
    if (oidcSubject) subjects.add(oidcSubject);
    if (runnerId) runners.add(runnerId);
    return { identity: { id, role: role as Role, runnerId, ...(poolId && { poolId }), ...(workspaces && { workspaces }), ...(projects && { projects }) }, ...(token && { digest: hash(token) }), ...(oidcSubject && { oidcSubject }) };
  });
  return { credentials, origin };
}

function authenticate(authorization: string | undefined, credentials: Credential[]) {
  const [scheme, encoded, remaining] = authorization?.split(" ") ?? [];
  if (!encoded || remaining !== undefined || encoded.length > 600) return;
  let id: string | undefined, token = encoded;
  if (scheme.toLowerCase() === "basic") {
    const input = Buffer.from(encoded, "base64").toString("utf8");
    const separator = input.indexOf(":");
    if (separator < 1) return;
    id = input.slice(0, separator);
    token = input.slice(separator + 1);
  } else if (scheme.toLowerCase() !== "bearer") return;
  const digest = hash(token);
  return credentials.find(credential => credential.digest && timingSafeEqual(digest, credential.digest) &&
    (id === undefined || id === credential.identity.id))?.identity;
}

const readPosts = new Set(["/api/environments/compile", "/api/environments/resolve", "/api/capacity/estimate", "/api/prompts/:id/render"]);
const operatorPosts = new Set([
  "/api/initiatives", "/api/initiatives/:id/plan", "/api/repositories/:id/inspect", "/api/repositories/:id/snapshot",
  "/api/packages/:id/dispatch", "/api/plans/:id/dispatch-ready", "/api/environments/provision",
  "/api/executions/:id/steer", "/api/executions/:id/cancel", "/api/executions/:id/resume",
  "/api/executions/:id/interactions/:requestId/reply",
  "/api/demo/preview",
  "/api/repositories/:id/rkp",
  "/api/prompts/:id/trial",
  "/api/initiatives/:id/execution-profile", // wave2-B2: a task's own profile, like its other options
  "/api/initiatives/:id/planner-route", // wave3-B3 (review fix): a task's own planning route
  "/api/initiatives/:id/github-ci/refresh", // wave2-B1: read a delivered draft's CI from GitHub now
  "/api/initiatives/:id/merge/recheck", // wave3-B1: read a pull request's readiness from GitHub now (a read; it merges nothing)
]);
const approverPosts = new Set([
  "/api/plans/:id/approve", "/api/plans/:id/packages/:pkg/complexity", "/api/plans/:id/packages/:pkg/skills/:skill/binding-policy",
  "/api/plans/:id/packages/:pkg/skill-profile", // wave2-B4
  "/api/plans/:id/contracts/approve", "/api/environments/:id/expand",
  "/api/integration/enqueue", "/api/delivery/:id/publish",
  "/api/executions/:id/interactions/:requestId/approval",
  "/api/prompts/:id/revisions", "/api/prompts/:id/activate", "/api/prompts/:id/export",
  "/api/initiatives/:id/merge", "/api/initiatives/:id/merge/ready-for-review", // wave3-B1: an approver authorizes each merge
]);
/** PUT routes an approver may call (any other PUT needs an admin). */
const approverPuts = new Set(["/api/prompts/:id/variants/:name"]);
const dispatchPaths = new Set(["/api/packages/:id/dispatch", "/api/plans/:id/dispatch-ready", "/api/environments/provision"]);
const runnerPaths = new Set(["/api/runners/register", "/api/runners/:id/heartbeat", "/api/runners/:id/jobs/claim", "/api/runners/:id/jobs/:jobId/complete", "/api/runners/:id/jobs/:jobId/objects", "/api/runners/:id/tools/:executionId"]);

const readOnlyMethod = (request: FastifyRequest) => request.method === "GET" || request.method === "HEAD";

/** The source-install and desktop loopback modes both accept browser writes only from Studio. */
export function installLoopbackAccess(app: FastifyInstance) {
  app.addHook("onRequest", async (req, reply) => {
    let host: URL;
    try { host = new URL("http://" + req.headers.host); }
    catch { return reply.code(403).send({ error: "invalid local Host" }); }
    if (!isLoopback(host.hostname.replace(/^\[|\]$/g, "")) || host.host !== req.headers.host) {
      return reply.code(403).send({ error: "expected a loopback Host" });
    }
    if (!readOnlyMethod(req) && (req.headers["sec-fetch-site"] === "cross-site" ||
        req.headers.origin !== undefined && req.headers.origin !== host.origin)) {
      return reply.code(403).send({ error: "cross-origin mutation denied" });
    }
  });
}

function authorized(request: FastifyRequest, identity: Identity) {
  const path = request.routeOptions.url;
  const body = request.body as { runnerId?: string; approvals?: unknown; network?: string; includeUncommitted?: boolean;
    rkp?: { decisionModel?: unknown; llm?: unknown }; decisionModel?: unknown; llm?: unknown } | undefined;
  if (identity.role === "admin") return true;
  if (identity.role === "runner") {
    if (request.method !== "POST") return false;
    if (path === "/api/runners/register") return body?.runnerId === identity.runnerId;
    return !!path && runnerPaths.has(path) && (request.params as { id?: string }).id === identity.runnerId;
  }
  if (readOnlyMethod(request)) return true;
  if (request.method === "PUT" && path && approverPuts.has(path)) return identity.role === "approver";
  if (request.method !== "POST" || !path || runnerPaths.has(path)) return false;
  if (readPosts.has(path)) return true;
  if (identity.role === "approver") return operatorPosts.has(path) || approverPosts.has(path);
  if (identity.role !== "operator" || !operatorPosts.has(path)) return false;
  if (path === "/api/initiatives" && (body?.rkp?.decisionModel || body?.rkp?.llm) ||
      path === "/api/repositories/:id/rkp" && (body?.decisionModel || body?.llm)) return false;
  if (path === "/api/repositories/:id/snapshot" && body?.includeUncommitted) return false;
  if (dispatchPaths.has(path) && (body?.network && body.network !== "restricted" || body?.approvals &&
      (!Array.isArray(body.approvals) || body.approvals.length))) return false;
  return true;
}

export function installAccess(app: FastifyInstance, config: AccessConfig,
  audit?: (entry: { identity: Identity; route: string; method: string; status: number }) => void,
  workload?: (authorization?: string) => Identity | undefined) {
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store").header("X-Content-Type-Options", "nosniff");
    if (config.sessions?.handles(request)) return;
    if (workload && request.method === "POST" && request.routeOptions.url === "/api/runners/enroll") return;
    const worker = workload?.(request.headers.authorization);
    const identity = worker ?? authenticate(request.headers.authorization, config.credentials) ?? config.sessions?.authenticate(request);
    if (identity?.role === "runner" && workload && !worker) return reply.code(401).send({ error: "managed worker enrollment is required" });
    if (!identity && config.sessions) {
      if (request.method === "GET" && request.url === "/" && !request.headers.authorization) return reply.redirect("/auth/login");
      return reply.code(401).send({ error: "Sign in to Studio at /auth/login." });
    }
    if (!identity) return reply.header("WWW-Authenticate", 'Basic realm="Dev Studio", charset="UTF-8"').code(401).send({ error: "authentication required" });
    request.studioIdentity = identity;
    const origin = config.origin ?? `${request.protocol}://${request.host}`;
    if (!readOnlyMethod(request) && (request.headers["sec-fetch-site"] === "cross-site" || request.headers.origin && request.headers.origin !== origin)) {
      return reply.code(403).send({ error: "cross-origin mutation denied" });
    }
  });
  app.addHook("preHandler", async (request, reply) => {
    if (config.sessions?.handles(request)) return;
    if (workload && request.method === "POST" && request.routeOptions.url === "/api/runners/enroll") return;
    if (!request.studioIdentity || !authorized(request, request.studioIdentity)) return reply.code(403).send({ error: "operation forbidden for this identity" });
  });
  app.addHook("onResponse", async (request, reply) => {
    if (request.studioIdentity && !readOnlyMethod(request) && request.routeOptions.url && !request.routeOptions.url.includes("/jobs/")) {
      audit?.({ identity: request.studioIdentity, route: request.routeOptions.url, method: request.method, status: reply.statusCode });
    }
  });
}

// ───────── Studio workspace and project checks (wave 1, B2) ─────────

/** Where a resource lives: the Studio workspace and, when it has one, the project. */
export interface ScopePair { studioWorkspaceId: string; projectId?: string }
/** A resource that belongs to no workspace (installation-wide: runners, the registry, global events). */
export const GLOBAL_SCOPE = "*";
const DEFAULT_WORKSPACES = ["default"];

/** True when the identity sees everything: no sign-in (loopback edition), an admin, or a "*" workspace grant with no project limit. */
export function unrestricted(identity: Identity | undefined) {
  return !identity || identity.role === "admin" || identity.role === "runner" || (identity.workspaces ?? DEFAULT_WORKSPACES).includes("*") && !identity.projects;
}

/**
 * Whether an identity may see a resource that lives in any of `pairs`. A resource found in no workspace is visible only to
 * unrestricted identities; one whose pairs include `GLOBAL_SCOPE` is visible to everyone signed in.
 */
export function canSee(identity: Identity | undefined, pairs: ScopePair[]) {
  if (unrestricted(identity)) return true;
  const workspaces = identity!.workspaces ?? DEFAULT_WORKSPACES;
  return pairs.some(pair => pair.studioWorkspaceId === GLOBAL_SCOPE || (workspaces.includes("*") || workspaces.includes(pair.studioWorkspaceId)) &&
    (!identity!.projects || !!pair.projectId && identity!.projects.includes(pair.projectId)));
}

export interface ScopeChecks {
  /**
   * The scopes of the resource a request names by ID (path parameters, or IDs in the body or query), or undefined when it
   * names none. An unknown ID yields [], which only an unrestricted identity passes.
   */
  resourceScopes(request: FastifyRequest): ScopePair[][] | undefined;
  /** Removes from a response what the identity may not see (list filters, usage lookups, event lists). */
  filterResponse(request: FastifyRequest, payload: unknown, visible: (pairs: ScopePair[]) => boolean): unknown;
}

/**
 * Extends the role gate with workspace and project checks: direct navigation, artifacts, usage lookups and event streams
 * that name a resource outside the identity's workspaces answer 404 (so an ID's existence is not revealed), and lists drop
 * what the identity cannot see. Runs after `installAccess` (its identity) and before any handler.
 */
export function installScopeChecks(app: FastifyInstance, checks: ScopeChecks) {
  app.addHook("preHandler", async (request, reply) => {
    if (reply.sent) return;
    const identity = request.studioIdentity;
    if (unrestricted(identity)) return;
    const named = checks.resourceScopes(request);
    if (named && !named.every(pairs => canSee(identity, pairs))) return reply.code(404).send({ error: "not found" });
  });
  app.addHook("preSerialization", async (request, _reply, payload) =>
    checks.filterResponse(request, payload, pairs => canSee(request.studioIdentity, pairs)));
}
