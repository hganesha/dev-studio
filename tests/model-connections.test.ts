import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Fastify from "fastify";
import { createPlatform, type Platform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { checkedGit, run } from "../packages/common/fsutil.ts";
import { ComponentRegistry } from "../packages/environment-factory/component-registry.ts";
import { EnvironmentFactory, type EnvironmentRequest } from "../packages/environment-factory/index.ts";
import { declaredRunners } from "../packages/environment-factory/runner-registry.ts";
import { loadPolicy } from "../packages/policy-engine/policy.ts";
import type { ExecutionAttempt, PhysicalRuntimePlan, ProvisionOptions } from "../packages/contracts/index.ts";

/**
 * wave2-B2: model connections. A connection holds a provider, an optional base URL and a key kept by reference in the secret
 * store; probes go through a fixture fetcher (no live provider). Docker egress follows the bound connection's hosts, and a
 * revoked connection stops a run before its first turn.
 */
const KEY = "sk-ant-fixture-KEY-0123456789abcdef";
const ROTATED = "sk-ant-fixture-ROTATED-fedcba9876543210";
const OPENAI_KEY = "sk-openai-fixture-KEY-5555aaaa";
const keyFile = () => join(mkdtempSync(join(tmpdir(), "devstudio-key-")), "secrets.key");
const terminal = (e: ExecutionAttempt) => ["Succeeded", "Failed", "Cancelled"].includes(e.state);

/** A provider that accepts KEY only, and an OpenAI endpoint whose failure message echoes the key (to prove scrubbing). */
function fixtureProvider() {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    const headers = Object.fromEntries(Object.entries(init?.headers ?? {})) as Record<string, string>;
    calls.push({ url: String(url), headers });
    if (String(url).startsWith("https://api.openai.com")) throw new Error(`connection reset while sending ${headers.authorization}`);
    if (headers["x-api-key"] !== KEY) return new Response(JSON.stringify({ error: `bad key ${headers["x-api-key"]}` }), { status: 401 });
    return new Response(JSON.stringify({ data: [{ id: "claude-fixture-large" }, { id: "claude-fixture-small" }] }), { status: 200 });
  }) as typeof fetch;
  return { calls, fetcher };
}

async function serve(p: Platform) {
  const app = Fastify();
  await registerRoutes(app, p);
  const bodies: string[] = [];
  const call = async (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, ...(payload !== undefined && { payload: payload as object }) });
    bodies.push(res.body);
    return { status: res.statusCode, body: res.body ? res.json<any>() : undefined };
  };
  return { app, call, bodies };
}

async function repoIn(p: Platform, root: string, name: string) {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  for (const [file, content] of Object.entries({ "money.js": "exports.total = (a, b) => a + b;\n", "test.cjs": "require('./money.js');\n" })) {
    mkdirSync(dirname(join(path, file)), { recursive: true }); writeFileSync(join(path, file), content);
  }
  await checkedGit(path, "init", "-q", "-b", "main");
  await checkedGit(path, "add", "-A");
  await checkedGit(path, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "baseline");
  const repo = await p.registerRepository(path, name);
  await p.inspectRepository(repo.id);
  return repo;
}

/** Every file under a directory, as text, for a search for a key in clear. */
function filesUnder(dir: string): { path: string; text: string }[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [{ path, text: readFileSync(path).toString("latin1") }];
  });
}

test("a connection is saved, probed, rotated and revoked, and its key never reaches responses, events, briefs, logs or the data directory in clear",
  { timeout: 120_000 }, async () => {
  const dir = join(DATA, "keys");
  const provider = fixtureProvider();
  const p = await createPlatform({ dataDir: join(dir, "data"), reconcile: false, secretsKeyFile: keyFile(), modelFetcher: provider.fetcher });
  const repo = await repoIn(p, dir, "money");
  const { app, call, bodies } = await serve(p);
  try {
    assert.equal((await call("POST", "/api/model-connections", { name: "Bad", provider: "anthropic", key: KEY, baseUrl: "http://gateway.example.test" })).status, 400);
    assert.equal((await call("POST", "/api/model-connections", { name: "Bad", provider: "anthropic", key: KEY, baseUrl: "https://user:pw@gateway.example.test" })).status, 400);
    assert.equal((await call("POST", "/api/model-connections", { name: "Bad", provider: "mistral", key: KEY })).status, 400);
    assert.equal((await call("POST", "/api/model-connections", { name: "Bad", provider: "anthropic", key: "has spaces in it" })).status, 400);

    const created = await call("POST", "/api/model-connections", { name: "Team Anthropic", provider: "anthropic", key: KEY });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.id;
    assert.deepEqual([created.body.hosts, created.body.state, created.body.key.set, created.body.probe], [["api.anthropic.com"], "active", true, undefined]);
    assert.equal(provider.calls.length, 0, "saving never calls the provider; testing access is a separate action");

    const probed = await call("POST", `/api/model-connections/${id}/probe`);
    assert.equal(probed.status, 200);
    assert.deepEqual([probed.body.probe.ok, probed.body.probe.models], [true, ["claude-fixture-large", "claude-fixture-small"]]);
    assert.match(probed.body.probe.detail, /The key works\. 2 models available/);
    assert.equal(provider.calls[0].url, "https://api.anthropic.com/v1/models?limit=100");
    assert.equal(provider.calls[0].headers["x-api-key"], KEY, "the probe sends the key in the provider's header");

    // rotation: a stale revision is refused; a new key clears the old probe, and the provider refuses it
    assert.equal((await call("PUT", `/api/model-connections/${id}/key`, { revision: 1, key: ROTATED })).status, 200);
    const stale = await call("PUT", `/api/model-connections/${id}/key`, { revision: 1, key: ROTATED });
    assert.deepEqual([stale.status, stale.body.code], [409, "stale-revision"]);
    const refused = await call("POST", `/api/model-connections/${id}/probe`);
    assert.deepEqual([refused.body.probe.ok, refused.body.probe.models], [false, []]);
    assert.match(refused.body.probe.detail, /Anthropic did not accept this key \(HTTP 401\)/);
    assert.equal((await call("PUT", `/api/model-connections/${id}/key`, { revision: 2, key: KEY })).status, 200);

    // a failure message that echoes the key is scrubbed before it is recorded
    const openai = await call("POST", "/api/model-connections", { name: "Team OpenAI", provider: "openai", key: OPENAI_KEY });
    const failed = await call("POST", `/api/model-connections/${openai.body.id}/probe`);
    assert.equal(failed.body.probe.ok, false);
    assert.match(failed.body.probe.detail, /Could not reach api\.openai\.com .*\[secret\]/);

    // a run bound to the connection: its readiness says whose key signs model requests
    const profile = await call("POST", "/api/execution-profiles", { name: "Fixture on Anthropic", harness: "fixture", connectionId: id });
    assert.equal(profile.status, 201, JSON.stringify(profile.body));
    const ws = (await call("GET", "/api/scopes/workspace/default/settings")).body;
    assert.equal((await call("PUT", "/api/scopes/workspace/default/settings", { revision: ws.revision, set: { executionProfile: profile.body.id } })).status, 200);
    const task = (await call("POST", "/api/initiatives", { title: "Add totals", objective: "Keep the total helper", repositoryIds: [repo.id], workflow: "feature", checks: { test: "node test.cjs" } })).body;
    const plan = (await call("POST", `/api/initiatives/${task.id}/plan`, {})).body;
    assert.equal(plan.executionProfile.connectionId, id);
    p.store.mutate(() => { p.store.state.plans[plan.id].packages[0].spec.execution.fixture = { stepDelayMs: 5, edits: [{ path: "notes.md", content: "checked\n" }] }; });
    p.approvePlan(plan.id);
    const ex = await p.engine.dispatch(plan.id, "WP-01", {});
    await waitFor(() => terminal(ex), 90_000, 50);
    const readiness = p.store.state.environments[ex.environmentId!].readiness;
    const line = readiness.find(r => r.probe === "model connection");
    assert.ok(line, JSON.stringify(readiness));
    assert.deepEqual([line!.ok, line!.blocking, line!.unsupported], [true, false, true]);
    assert.match(line!.detail, /Team Anthropic · no egress limit on native runs\. fixture\.cli cannot be pointed at Studio's model proxy, so this run uses the key configured on its runner/);
    assert.ok(ex.briefRef, "the run rendered a brief");

    const revoked = await call("POST", `/api/model-connections/${id}/revoke`, { revision: 3 });
    assert.deepEqual([revoked.status, revoked.body.state, revoked.body.key.set], [200, "revoked", false]);
    assert.equal(p.secrets.has({ kind: "connection", id }, "model-provider-key"), false, "revoking removes the key");
    assert.equal((await call("POST", `/api/model-connections/${id}/probe`)).status, 409);

    const listed = await call("GET", "/api/model-connections");
    assert.deepEqual(listed.body.connections.map((c: any) => [c.name, c.state]), [["Team Anthropic", "revoked"], ["Team OpenAI", "active"]]);
    assert.ok(p.ledger.query({}).some(e => e.eventType === "model.connection.revoked"));
  } finally {
    await app.close();
  }
  for (const secret of [KEY, ROTATED, OPENAI_KEY]) {
    for (const body of bodies) assert.ok(!body.includes(secret), "no API response carries a key");
    for (const file of filesUnder(join(dir, "data"))) assert.ok(!file.text.includes(secret), `${file.path} holds a key in clear`);
  }
  assert.ok(filesUnder(join(dir, "data")).some(f => f.path.endsWith("secrets.json")), "the keys were stored, encrypted, beside the data");
});

test("Docker egress for a bound run lists its connection's hosts and the harness's own endpoints; a run with no connection keeps the harness's endpoints", async () => {
  const dir = join(DATA, "egress");
  const p = await createPlatform({ dataDir: join(dir, "data"), reconcile: false, secretsKeyFile: keyFile(), modelFetcher: fixtureProvider().fetcher });
  const repo = await repoIn(p, dir, "money");
  const { app, call } = await serve(p);
  try {
    const gateway = (await call("POST", "/api/model-connections", { name: "Gateway", provider: "anthropic", key: KEY, baseUrl: "https://gateway.example.test/anthropic/" })).body;
    assert.deepEqual([gateway.baseUrl, gateway.hosts], ["https://gateway.example.test/anthropic", ["gateway.example.test"]]);
    const profile = (await call("POST", "/api/execution-profiles", { name: "Through the gateway", harness: "fixture", connectionId: gateway.id })).body;
    const task = (await call("POST", "/api/initiatives", { title: "Egress", objective: "Egress", repositoryIds: [repo.id], workflow: "feature", checks: { test: "node test.cjs" } })).body;
    assert.equal((await call("POST", `/api/initiatives/${task.id}/execution-profile`, { profileId: profile.id })).status, 200);
    const plan = (await call("POST", `/api/initiatives/${task.id}/plan`, {})).body;
    assert.ok(plan.id, JSON.stringify(plan));
    p.approvePlan(plan.id);

    // stop each attempt at compilation: what matters is the request the engine made, not a Docker run
    const requests: EnvironmentRequest[] = [];
    const compile = p.factory.compile.bind(p.factory);
    p.factory.compile = (req) => { requests.push(req); return { ...compile(req), status: "blocked", blockedReasons: ["stopped by the test"] }; };
    const ex = await p.engine.dispatch(plan.id, "WP-01", { network: "approved-model-endpoints" });
    await waitFor(() => terminal(ex), 30_000, 20);
    assert.deepEqual(requests[0].modelHosts, ["gateway.example.test"], "the engine asks for the connection's hosts");
    assert.equal(requests[0].modelBroker, undefined, "the fixture harness cannot take a base URL, so Studio's proxy does not broker it");

    // the planner binds those hosts, and only those, to a Docker runner
    const registry = new ComponentRegistry();
    const docker = { ...declaredRunners()[0], runnerId: "docker-proof", platform: { os: "linux" as const, architecture: "amd64" as const }, runtimes: ["docker" as const],
      declaredOnly: false, status: "ready" as const, networkProfiles: ["restricted", "approved-model-endpoints"], securityProfiles: ["standard"] };
    const factory = new EnvironmentFactory(registry, loadPolicy("default"), () => [docker]);
    const base = { repositoryId: "fixture", commit: "HEAD", platform: docker.platform, requireLive: true, network: "approved-model-endpoints" };
    const bound = factory.compile({ ...base, harness: "claude", modelHosts: requests[0].modelHosts });
    assert.equal(bound.status, "compiled", bound.blockedReasons.join("; "));
    // until the proxy broker signs requests, the harness still calls its own provider with the runner's key (wave 2 review)
    assert.deepEqual(bound.physicalPlan?.modelHosts, ["gateway.example.test", "api.anthropic.com"], "the connection's hosts, and the endpoint the harness actually calls");
    assert.deepEqual(factory.compile({ ...base, harness: "claude" }).physicalPlan?.modelHosts, ["api.anthropic.com"], "legacy: no connection, same endpoints as before");
    assert.deepEqual(factory.compile({ ...base, harness: "fixture", modelHosts: ["gateway.example.test"] }).physicalPlan?.modelHosts, ["gateway.example.test"]);
  } finally {
    await app.close();
  }

  // the proxy built from those hosts refuses the provider's public endpoint
  const modelProxy = await import(new URL("../adapters/runtime-docker/model-proxy.mjs", import.meta.url).href);
  const proxy = modelProxy.createModelProxy(["gateway.example.test"], { resolve: async () => [{ address: "8.8.8.8", family: 4 }] }).listen(0, "127.0.0.1");
  await once(proxy, "listening");
  try {
    const socket = connect({ host: "127.0.0.1", port: (proxy.address() as { port: number }).port });
    await once(socket, "connect");
    socket.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n");
    const [reply] = await once(socket, "data");
    assert.match(String(reply), /^HTTP\/1\.1 403/);
    socket.destroy();
  } finally {
    await new Promise<void>(resolve => proxy.close(() => resolve()));
  }
});

test("a bound Claude run on local Docker hands the connection's key to the model proxy only, and egress is the connection's hosts",
  { timeout: 60_000 }, async () => {
  const dir = join(DATA, "brokered");
  const p = await createPlatform({ dataDir: join(dir, "data"), reconcile: false, secretsKeyFile: keyFile(), modelFetcher: fixtureProvider().fetcher });
  const repo = await repoIn(p, dir, "money");
  const { app, call, bodies } = await serve(p);
  // this machine's own Docker runner, whether or not the host has Docker: the run stops at provisioning
  const local = Object.values(p.store.state.runners).find(r => r.poolId === "local" && r.runtimes.includes("native"))!;
  const docker = { ...local, runnerId: local.runnerId + "-docker", runtimes: ["docker" as const], installedComponents: [], integrationProbes: undefined,
    networkProfiles: ["restricted", "approved-registry", "approved-model-endpoints"], capacity: { cpu: 64, memoryGB: 256, diskGB: 500 } };
  p.store.mutate(s => { s.runners[docker.runnerId] = docker; });
  const provisioned: { plan: PhysicalRuntimePlan; options?: ProvisionOptions }[] = [];
  p.runtimes.docker!.provision = async (plan, _path, options) => { provisioned.push({ plan, options }); throw new Error("stopped by the test"); };
  let ex: ExecutionAttempt;
  try {
    const gateway = (await call("POST", "/api/model-connections", { name: "Gateway", provider: "anthropic", key: KEY, baseUrl: "https://gateway.example.test/anthropic" })).body;
    const profile = (await call("POST", "/api/execution-profiles", { name: "Claude through the gateway", harness: "claude", connectionId: gateway.id })).body;
    const task = (await call("POST", "/api/initiatives", { title: "Broker", objective: "Broker", repositoryIds: [repo.id], workflow: "feature", checks: { test: "node test.cjs" } })).body;
    assert.equal((await call("POST", `/api/initiatives/${task.id}/execution-profile`, { profileId: profile.id })).status, 200);
    const plan = (await call("POST", `/api/initiatives/${task.id}/plan`, {})).body;
    p.approvePlan(plan.id);
    ex = await p.engine.dispatch(plan.id, "WP-01", { network: "approved-model-endpoints", runnerId: docker.runnerId });
    await waitFor(() => terminal(ex), 30_000, 20);
    assert.equal(provisioned.length, 1, ex.error);
    const [{ plan: physical, options }] = provisioned;
    assert.deepEqual(physical.modelHosts, ["gateway.example.test"], "only the connection's hosts: claude never calls api.anthropic.com itself");
    assert.deepEqual(physical.modelBroker, { connectionId: gateway.id });
    assert.deepEqual(options?.modelBroker, { connectionId: gateway.id, provider: "anthropic", origin: "https://gateway.example.test/anthropic", key: KEY },
      "the connection's route and key reach the Docker runtime, in memory");
    assert.equal(options?.modelAccess, true);
    assert.equal(p.store.state.environments[ex.environmentId!].compiled.physicalPlan?.modelBroker?.connectionId, gateway.id, "the plan records which connection signs, never its key");

    // the preflight line says whose key signs, and why a run keeps the runner's key where Studio's proxy cannot sign
    const pinned = p.store.state.plans[plan.id].executionProfile!;
    const brokered = p.models.preflight(pinned, "docker", "claude.cli", true);
    assert.deepEqual([brokered.ok, brokered.blocking, brokered.unsupported], [true, false, undefined]);
    assert.equal(brokered.detail, "Gateway · Docker egress limited to gateway.example.test. Studio's model proxy signs this run's model requests with this connection's key; claude.cli never holds it.");
    assert.equal(p.models.preflight(pinned, "native", "claude.cli").detail, "Gateway · no egress limit on native runs. Studio's model proxy signs requests for claude.cli on local Docker runs only, " +
      "so this run uses the key configured on its runner (ANTHROPIC_API_KEY), not this connection's key.");
    assert.match(p.models.preflight({ ...pinned, harness: "opencode" }, "docker", "opencode.cli").detail,
      /^Gateway · Docker egress limited to gateway\.example\.test and opencode's own model endpoints\. opencode\.cli cannot be pointed at Studio's model proxy, so this run uses the key configured on its runner/);
  } finally {
    await app.close();
  }
  assert.match(ex!.error ?? "", /stopped by the test/);
  const events = JSON.stringify(p.ledger.query({ executionId: ex!.executionId }));
  assert.ok(!events.includes(KEY), "no event carries the key");
  for (const body of bodies) assert.ok(!body.includes(KEY), "no API response carries the key");
  for (const file of filesUnder(join(dir, "data"))) assert.ok(!file.text.includes(KEY), `${file.path} holds the key in clear`);
});

test("a brokered proxy route signs requests with the connection's key and drops the agent's own credentials", async () => {
  const cert = join(DATA, "broker-cert.pem"), key = join(DATA, "broker-key.pem");
  const setup = await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=gateway.example.test",
    "-addext", "subjectAltName=DNS:gateway.example.test", "-keyout", key, "-out", cert]);
  assert.equal(setup.code, 0, setup.stderr);
  const seen: { url?: string; headers: Record<string, unknown>; body: string }[] = [];
  const upstream = createHttpsServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", d => { body += d; }).on("end", () => {
      seen.push({ url: req.url, headers: req.headers, body });
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    });
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = (upstream.address() as { port: number }).port;
  const modelProxy = await import(new URL("../adapters/runtime-docker/model-proxy.mjs", import.meta.url).href);
  assert.throws(() => modelProxy.createModelProxy(["gateway.example.test"], { brokers: { r1: { origin: "https://elsewhere.example.test", header: "x-api-key", key: KEY } } }),
    /invalid brokered model route/, "a route must stay on the allowlist");
  const proxy = modelProxy.createModelProxy(["gateway.example.test"], {
    resolve: async () => [{ address: "8.8.8.8", family: 4 }],
    brokers: { r1: { origin: "https://gateway.example.test/anthropic", header: "x-api-key", key: KEY } },
    upstream: (options: Record<string, unknown>, done: (res: unknown) => void) => httpsRequest({ ...options, host: "127.0.0.1", port, ca: readFileSync(cert) }, done),
  }).listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const send = (path: string, headers: Record<string, string>, body?: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: (proxy.address() as { port: number }).port, path, method: body ? "POST" : "GET", headers }, res => {
      let text = ""; res.setEncoding("utf8").on("data", d => { text += d; }).on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
  try {
    const ok = await send("/broker/r1/v1/messages?beta=true", { authorization: "Bearer agent-placeholder", "x-api-key": "agent-placeholder", "content-type": "application/json" }, '{"model":"m"}');
    assert.deepEqual([ok.status, ok.body], [200, '{"ok":true}']);
    assert.equal(seen[0].url, "/anthropic/v1/messages?beta=true");
    assert.equal(seen[0].headers["x-api-key"], KEY, "the proxy adds the connection's key");
    assert.equal(seen[0].headers.authorization, undefined, "the agent's own credential is dropped");
    assert.equal(seen[0].headers.host, "gateway.example.test");
    assert.equal(seen[0].body, '{"model":"m"}');
    assert.equal((await send("/broker/other/v1/models", {})).status, 403, "an unknown route is refused");
    for (const climb of ["/broker/r1/../admin", "/broker/r1/v1/%2e%2e/admin", "/broker/r1/v1/..%2Fadmin", "/broker/r1/./v1/models"]) {
      assert.equal((await send(climb, {})).status, 403, `a path that climbs out of the route is refused: ${climb}`);
    }
    assert.equal((await send("/v1/models", {})).status, 403);
  } finally {
    await Promise.all([new Promise<void>(resolve => proxy.close(() => resolve())), new Promise<void>(resolve => upstream.close(() => resolve()))]);
  }
});

test("a revoked connection stops the run before its first turn, with the reason", { timeout: 60_000 }, async () => {
  const dir = join(DATA, "revoked");
  const p = await createPlatform({ dataDir: join(dir, "data"), reconcile: false, secretsKeyFile: keyFile(), modelFetcher: fixtureProvider().fetcher });
  const repo = await repoIn(p, dir, "money");
  const { app, call } = await serve(p);
  try {
    const connection = (await call("POST", "/api/model-connections", { name: "Team Anthropic", provider: "anthropic", key: KEY })).body;
    const profile = (await call("POST", "/api/execution-profiles", { name: "Fixture", harness: "fixture", connectionId: connection.id })).body;
    const project = (await call("GET", "/api/projects/default")).body;
    assert.equal((await call("PUT", "/api/scopes/project/default/settings", { revision: 0, set: { executionProfile: profile.id } })).status, 200, JSON.stringify(project));
    const task = (await call("POST", "/api/initiatives", { title: "Totals", objective: "Totals", repositoryIds: [repo.id], workflow: "feature", checks: { test: "node test.cjs" } })).body;
    const plan = (await call("POST", `/api/initiatives/${task.id}/plan`, {})).body;
    p.approvePlan(plan.id);
    assert.equal((await call("POST", `/api/model-connections/${connection.id}/revoke`, { revision: 1 })).status, 200);

    const ex = await p.engine.dispatch(plan.id, "WP-01", {});
    await waitFor(() => terminal(ex), 30_000, 20);
    assert.equal(ex.state, "Failed");
    assert.match(ex.blocked?.reasons[0] ?? "", /^Model connection Team Anthropic was revoked by studio-user on \d{4}-\d{2}-\d{2}\. Bind profile Fixture to an active connection, then make a new plan\.$/);
    assert.equal(ex.environmentId, undefined, "nothing was provisioned");
    const events = p.ledger.query({ executionId: ex.executionId }).map(e => e.eventType);
    assert.ok(!events.includes("agent.execution.started") && !events.includes("environment.provisioned"), events.join(", "));
    assert.equal(p.store.state.packageStates[JSON.stringify([plan.id, "WP-01"])].state, "Blocked");
    // a new profile cannot bind the revoked connection
    assert.equal((await call("POST", "/api/execution-profiles", { name: "Again", harness: "fixture", connectionId: connection.id })).status, 400);
  } finally {
    await app.close();
  }
});
