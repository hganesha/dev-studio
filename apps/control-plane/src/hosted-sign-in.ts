import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { FastifyInstance, FastifyRequest } from "fastify";
import * as oidc from "openid-client";
import type { AccessConfig, Identity } from "./access.ts";

const SESSION = "__Host-studio-session";
const STATE = "__Host-studio-state";
const random = () => randomBytes(32).toString("base64url");
const digest = (text: string) => createHash("sha256").update(text).digest("base64url");
const cookie = (name: string, value: string, age: number) =>
  name + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + age;
const readCookie = (request: FastifyRequest, name: string) => request.headers.cookie?.split(/;\s*/)
  .find(entry => entry.startsWith(name + "="))?.slice(name.length + 1);
const endpoints = new Set(["/auth/login", "/auth/callback", "/auth/cli", "/auth/logout", "/auth/signed-out"]);

interface Session { identity: Identity; expires: number; streams: Set<FastifyRequest["raw"]> }
interface Pending { verifier: string; nonce: string; challenge?: string; expires: number }
interface Ticket { identity: Identity; challenge: string; expires: number; sessionExpires: number }

/** Confidential OIDC client. Only an explicitly provisioned issuer/subject pair maps to a Studio identity. */
export async function loadOidc(env: NodeJS.ProcessEnv = process.env) {
  const issuer = env.DEVSTUDIO_OIDC_ISSUER;
  const id = env.DEVSTUDIO_OIDC_CLIENT_ID;
  const path = env.DEVSTUDIO_OIDC_CLIENT_SECRET_FILE;
  if (!issuer && !id && !path) return;
  if (!issuer || !id || !path || new URL(issuer).protocol !== "https:") {
    throw new Error("Configure the HTTPS OIDC issuer, client ID and client secret file together.");
  }
  const secret = readFileSync(path, "utf8").trim();
  if (!secret) throw new Error("Empty OIDC client secret.");
  return oidc.discovery(new URL(issuer), id, secret, oidc.ClientSecretBasic(secret), { timeout: 10 });
}

export function installSignIn(app: FastifyInstance, access: AccessConfig, client: oidc.Configuration) {
  const origin = access.origin;
  if (!origin?.startsWith("https://")) throw new Error("OIDC sign-in requires an HTTPS Studio origin.");
  oidc.enableNonRepudiationChecks(client);
  const redirect = origin + "/auth/callback";
  const pending = new Map<string, Pending>();
  const tickets = new Map<string, Ticket>();
  const sessions = new Map<string, Session>();
  const remove = (id: string) => {
    const session = sessions.get(id);
    sessions.delete(id);
    for (const stream of session?.streams ?? []) stream.destroy();
  };
  function sweep() {
    const now = Date.now();
    for (const [id, grant] of pending) if (grant.expires <= now) pending.delete(id);
    for (const [id, grant] of tickets) if (grant.expires <= now) tickets.delete(id);
    for (const [id, session] of sessions) if (session.expires <= now) remove(id);
  }
  const timer = setInterval(sweep, 10_000);
  timer.unref();
  app.addHook("onClose", async () => { clearInterval(timer); });
  function issue(identity: Identity, expires: number) {
    const token = random();
    sessions.set(digest(token), { identity, expires, streams: new Set() });
    return token;
  }
  function sessionKey(request: FastifyRequest) {
    const auth = request.headers.authorization;
    const token = auth ? /^Bearer ([\w-]{43})$/i.exec(auth)?.[1] : readCookie(request, SESSION);
    return token && digest(token);
  }
  access.sessions = {
    handles: request => endpoints.has(request.routeOptions.url ?? ""),
    authenticate(request) {
      const key = sessionKey(request);
      if (!key) return;
      const session = sessions.get(key);
      if (!session || session.expires <= Date.now()) return;
      if (!request.headers.authorization && !["GET", "HEAD"].includes(request.method) && request.headers.origin !== origin) return;
      if (["/api/events/stream", "/api/executions/:id/events"].includes(request.routeOptions.url ?? "")) {
        session.streams.add(request.raw);
        request.raw.once("close", () => session.streams.delete(request.raw));
      }
      request.studioBrowserSession = !request.headers.authorization;
      return session.identity;
    },
  };

  app.get<{ Querystring: { cli?: string } }>("/auth/login", async (request, reply) => {
    const challenge = request.query.cli;
    if (challenge !== undefined && (typeof challenge !== "string" || !/^[\w-]{43}$/.test(challenge))) return reply.code(400).send({ error: "Invalid CLI challenge." });
    sweep();
    if (pending.size >= 1024 || tickets.size >= 1024 || sessions.size >= 4096) return reply.code(429).send({ error: "Sign-in capacity reached." });
    const state = random(), nonce = random(), verifier = oidc.randomPKCECodeVerifier();
    pending.set(state, { nonce, verifier, challenge, expires: Date.now() + 300_000 });
    const url = oidc.buildAuthorizationUrl(client, { redirect_uri: redirect, scope: "openid", response_type: "code",
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256", state, nonce });
    return reply.header("Set-Cookie", cookie(STATE, state, 300)).redirect(url.href);
  });

  app.get("/auth/callback", async (request, reply) => {
    const state = readCookie(request, STATE);
    const flow = state && pending.get(state);
    reply.header("Set-Cookie", cookie(STATE, "", 0)).header("Referrer-Policy", "no-referrer");
    if (!state || !flow || flow.expires <= Date.now()) return reply.code(400).send({ error: "Sign in again." });
    pending.delete(state);
    try {
      const current = new URL(redirect);
      current.search = new URL(request.url, origin).search;
      const tokens = await oidc.authorizationCodeGrant(client, current, {
        expectedState: state, expectedNonce: flow.nonce, pkceCodeVerifier: flow.verifier, idTokenExpected: true,
      });
      const claims = tokens.claims();
      const identity = claims?.sub && access.credentials.find(c => c.oidcSubject === claims.sub)?.identity;
      if (!claims || !identity || identity.role === "runner" || claims.exp * 1000 <= Date.now()) {
        return reply.code(403).send({ error: "No active Studio grant for this sign-in." });
      }
      const expires = Math.min(claims.exp * 1000, Date.now() + 8 * 3600_000);
      if (flow.challenge) {
        const code = random();
        tickets.set(digest(code), { identity, challenge: flow.challenge, expires: Date.now() + 60_000, sessionExpires: expires });
        return reply.type("text/plain").send("Paste this one-time code into the Studio CLI that started sign-in within 60 seconds.\n\n" + code + "\n");
      }
      const token = issue(identity, expires);
      return reply.header("Set-Cookie", cookie(SESSION, token, Math.floor((expires - Date.now()) / 1000))).redirect("/");
    } catch {
      return reply.code(401).send({ error: "Identity verification failed. Sign in again." });
    }
  });
  app.post<{ Body: { code?: string; verifier?: string } }>("/auth/cli", { bodyLimit: 1024 }, async (request, reply) => {
    const { code, verifier } = request.body ?? {};
    if (typeof code !== "string" || typeof verifier !== "string") return reply.code(400).send({ error: "Missing sign-in code." });
    const key = digest(code);
    const ticket = tickets.get(key);
    if (!ticket || ticket.expires <= Date.now() || ticket.sessionExpires <= Date.now() || ticket.challenge !== digest(verifier)) {
      return reply.code(401).send({ error: "Invalid or expired CLI grant." });
    }
    tickets.delete(key);
    return { token: issue(ticket.identity, ticket.sessionExpires), expires: ticket.sessionExpires };
  });
  app.get("/auth/signed-out", async (_request, reply) =>
    reply.type("text/html").send('<!doctype html><title>Signed out</title><p>Signed out of Studio.</p><a href="/auth/login">Sign in again</a>'));
  app.post("/auth/logout", async (request, reply) => {
    if (!request.headers.authorization && request.headers.origin !== origin) return reply.code(403).send({ error: "Origin required." });
    const key = sessionKey(request);
    if (key) remove(key);
    return reply.header("Set-Cookie", cookie(SESSION, "", 0)).send({ signedOut: true });
  });
}
