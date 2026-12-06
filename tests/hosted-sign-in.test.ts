import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { test } from "node:test";
import Fastify from "fastify";
import * as oidc from "openid-client";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { installSignIn } from "../apps/control-plane/src/hosted-sign-in.ts";

const origin = "https://studio.test";
const issuer = "https://issuer.test";
const digest = (s: string) => createHash("sha256").update(s).digest("base64url");
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

test("OIDC verifies the signature, state, nonce and mapped subject before browser and CLI sessions can use Studio", async t => {
  const app = Fastify();
  t.after(() => app.close());
  const config = parseCredentials([{ id: "operator", role: "operator", oidcSubject: "employee-1", projects: ["pilot"] }], origin);
  assert.throws(() => parseCredentials([{ id: "worker", role: "runner", runnerId: "x", oidcSubject: "employee-1" }]));
  const client = new oidc.Configuration({ issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
    jwks_uri: issuer + "/jwks" }, "studio", "fixture-client-secret");
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let nonce: string, challenge: string, mode = "ok";
  client[oidc.customFetch] = async (url, init) => {
    if (url.toString() === issuer + "/jwks") return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "one" }] });
    assert.equal(url.toString(), issuer + "/token");
    const body = new URLSearchParams(String(init.body));
    assert.equal(body.get("redirect_uri"), origin + "/auth/callback");
    assert.equal(digest(body.get("code_verifier")!), challenge);
    const iat = Math.floor(Date.now() / 1000);
    const claims = { iss: issuer, aud: "studio", iat, exp: iat + 300, sub: mode === "unknown" ? "other" : "employee-1",
      nonce: mode === "nonce" ? "incorrect" : nonce };
    const message = encode({ alg: "RS256", kid: "one" }) + "." + encode(claims);
    const signature = sign("sha256", Buffer.from(message), privateKey).toString("base64url");
    return Response.json({ id_token: message + "." + (mode === "signature" ? "invalid" : signature), access_token: "provider-only", token_type: "Bearer" });
  };
  installSignIn(app, config, client);
  installAccess(app, config);
  app.get("/", async req => req.studioIdentity);
  app.post("/api/initiatives", async () => ({ ok: true }));
  app.post("/api/plans/:id/approve", async () => ({ ok: true }));
  assert.equal((await app.inject("/")).headers.location, "/auth/login");

  async function signIn(scenario: string, cli = "") {
    mode = scenario;
    const login = await app.inject("/auth/login" + (cli && "?cli=" + cli));
    const params = new URL(login.headers.location!).searchParams;
    assert.equal(params.get("code_challenge_method"), "S256");
    nonce = params.get("nonce")!;
    challenge = params.get("code_challenge")!;
    const state = scenario === "state" ? "wrong" : params.get("state");
    return app.inject({ url: "/auth/callback?code=issued&state=" + state, cookies: { "__Host-studio-state": login.cookies[0].value } });
  }
  for (const scenario of ["state", "nonce", "signature", "unknown"]) {
    const refused = await signIn(scenario);
    assert.equal(refused.statusCode, scenario === "unknown" ? 403 : 401, scenario);
  }
  const response = await signIn("ok");
  assert.equal(response.statusCode, 302, response.body);
  const browser = response.cookies.find(c => c.name === "__Host-studio-session")!;
  assert.ok(browser.httpOnly && browser.secure && browser.sameSite === "Lax");
  const cookies = { [browser.name]: browser.value };
  assert.deepEqual((await app.inject({ url: "/", cookies })).json(), { id: "operator", role: "operator", projects: ["pilot"] });
  assert.equal((await app.inject({ url: "/api/initiatives", method: "POST", cookies, headers: { origin } })).statusCode, 200);
  assert.equal((await app.inject({ url: "/api/initiatives", method: "POST", cookies })).statusCode, 401);
  assert.equal((await app.inject({ url: "/api/plans/x/approve", method: "POST", cookies, headers: { origin } })).statusCode, 403);
  assert.equal((await app.inject({ url: "/auth/logout", method: "POST", cookies, headers: { origin } })).statusCode, 200);
  assert.equal((await app.inject({ url: "/", cookies })).statusCode, 302);

  const verifier = randomBytes(32).toString("base64url");
  const ticket = await signIn("ok", digest(verifier));
  const code = ticket.body.trim().split("\n").at(-1);
  const redeem = (proof: string) => app.inject({ url: "/auth/cli", method: "POST", payload: { code, verifier: proof } });
  assert.equal((await redeem("stolen")).statusCode, 401);
  const cli = await redeem(verifier);
  assert.equal(cli.statusCode, 200);
  assert.equal((await redeem(verifier)).statusCode, 401);
  const headers = { authorization: "Bearer " + cli.json().token };
  assert.equal((await app.inject({ url: "/api/initiatives", method: "POST", headers })).statusCode, 200);
  assert.equal((await app.inject({ url: "/auth/logout", method: "POST", headers })).statusCode, 200);
  assert.equal((await app.inject({ url: "/api/initiatives", method: "POST", headers })).statusCode, 401);
});
