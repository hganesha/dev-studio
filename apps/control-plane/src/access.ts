import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { FastifyInstance, FastifyRequest } from "fastify";

const roles = ["viewer", "operator", "approver", "admin", "runner"] as const;
type Role = typeof roles[number];
interface Identity { id: string; role: Role; runnerId?: string }
interface Credential { identity: Identity; digest: Buffer }
export interface AccessConfig { origin?: string; credentials: Credential[] }

declare module "fastify" {
  interface FastifyRequest { studioIdentity?: Identity }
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
  const ids = new Set<string>(), tokens = new Set<string>(), runners = new Set<string>();
  const credentials = config.map(value => {
    const { id, role, runnerId, token } = value ?? {};
    if (typeof id !== "string" || !/^[a-zA-Z0-9_.@-]{1,128}$/.test(id) || ids.has(id) ||
        typeof token !== "string" || !/^[a-zA-Z0-9._~+/-]{32,256}$/.test(token) || tokens.has(token) || !roles.includes(role) ||
        (role === "runner" ? typeof runnerId !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(runnerId) || runners.has(runnerId) : runnerId !== undefined)) {
      throw new Error("invalid or duplicate control-plane identity, token, role or runner assignment");
    }
    ids.add(id);
    tokens.add(token);
    if (runnerId) runners.add(runnerId);
    return { identity: { id, role: role as Role, runnerId }, digest: hash(token) };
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
  return credentials.find(credential => timingSafeEqual(digest, credential.digest) &&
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
]);
const approverPosts = new Set([
  "/api/plans/:id/approve", "/api/plans/:id/packages/:pkg/complexity", "/api/plans/:id/contracts/approve", "/api/environments/:id/expand",
  "/api/integration/enqueue", "/api/delivery/:id/publish",
  "/api/executions/:id/interactions/:requestId/approval",
  "/api/prompts/:id/revisions", "/api/prompts/:id/activate", "/api/prompts/:id/export",
]);
/** PUT routes an approver may call (any other PUT needs an admin). */
const approverPuts = new Set(["/api/prompts/:id/variants/:name"]);
const dispatchPaths = new Set(["/api/packages/:id/dispatch", "/api/plans/:id/dispatch-ready", "/api/environments/provision"]);
const runnerPaths = new Set(["/api/runners/register", "/api/runners/:id/heartbeat", "/api/runners/:id/jobs/claim", "/api/runners/:id/jobs/:jobId/complete"]);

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
  audit?: (entry: { identity: Identity; route: string; method: string; status: number }) => void) {
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store").header("X-Content-Type-Options", "nosniff");
    const identity = authenticate(request.headers.authorization, config.credentials);
    if (!identity) return reply.header("WWW-Authenticate", 'Basic realm="Dev Studio", charset="UTF-8"').code(401).send({ error: "authentication required" });
    request.studioIdentity = identity;
    const origin = config.origin ?? `${request.protocol}://${request.host}`;
    if (!readOnlyMethod(request) && (request.headers["sec-fetch-site"] === "cross-site" || request.headers.origin && request.headers.origin !== origin)) {
      return reply.code(403).send({ error: "cross-origin mutation denied" });
    }
  });
  app.addHook("preHandler", async (request, reply) => {
    if (!request.studioIdentity || !authorized(request, request.studioIdentity)) return reply.code(403).send({ error: "operation forbidden for this identity" });
  });
  app.addHook("onResponse", async (request, reply) => {
    if (request.studioIdentity && !readOnlyMethod(request) && request.routeOptions.url && !request.routeOptions.url.includes("/jobs/")) {
      audit?.({ identity: request.studioIdentity, route: request.routeOptions.url, method: request.method, status: reply.statusCode });
    }
  });
}
