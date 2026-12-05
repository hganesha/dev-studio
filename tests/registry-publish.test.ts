import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import Fastify from "fastify";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { packageKey } from "../packages/persistence/store.ts";

// Registry publication, tested with the real npm client against a small registry that speaks the npm protocol on this machine.
// Nothing here touches a public registry.

const TOKEN = "fixture_registry_token_for_loopback_only";
process.env.DEVSTUDIO_TEST_REGISTRY_TOKEN = TOKEN;

type Doc = { name: string; versions: Record<string, any>; "dist-tags": Record<string, string>; _rev: string };
async function startRegistry(opts: { refuse?: string[] } = {}) {
  const docs = new Map<string, Doc>(), files = new Map<string, Buffer>();
  const log: string[] = [];
  let address = "";
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const send = (status: number, body?: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(body === undefined ? "" : JSON.stringify(body)); };
    log.push(`${req.method} ${url.pathname}`);
    const write = req.method !== "GET";
    if (write && req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: "unauthorized" });
    const [name, a, b, c, d] = parts;
    const doc = docs.get(name);
    if (req.method === "GET" && parts.length === 1) return doc ? send(200, doc) : send(404, { error: "not found" });
    if (req.method === "GET" && a === "-") { const f = files.get(b); if (!f) return send(404); res.writeHead(200, { "content-type": "application/octet-stream" }); return res.end(f); }
    if (req.method === "PUT" && parts.length === 1) {
      if (opts.refuse?.includes(name)) return send(403, { error: "publishing is not allowed for this package" });
      const body = JSON.parse(raw.toString());
      const [version, manifest] = Object.entries(body.versions)[0] as [string, any];
      if (doc?.versions[version]) return send(409, { error: "version exists" });
      const next: Doc = doc ?? { name, versions: {}, "dist-tags": {}, _rev: "1-x" };
      for (const [file, att] of Object.entries<any>(body._attachments)) { files.set(file, Buffer.from(att.data, "base64")); manifest.dist.tarball = `${address}/${name}/-/${file}`; }
      next.versions[version] = manifest; Object.assign(next["dist-tags"], body["dist-tags"]); docs.set(name, next);
      return send(201, { ok: true });
    }
    if (req.method === "PUT" && a === "-rev") { const body = JSON.parse(raw.toString()); docs.set(name, { ...body, _rev: "2-x" }); return send(201, { ok: true }); }
    if (req.method === "DELETE" && a === "-rev") { docs.delete(name); return send(200, { ok: true }); }
    if (req.method === "DELETE" && a === "-") { files.delete(b); return send(200, { ok: true }); }
    return send(404, { error: `unhandled ${req.method} ${url.pathname}` });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  address = `http://127.0.0.1:${(server.address() as any).port}`;
  return { url: address, docs, log, close: () => new Promise(resolve => server.close(resolve)) };
}

let counter = 0;
function makeRepo(name: string, version = "1.0.0", files: Record<string, string> = {}) {
  const dir = join(DATA, `rp-${++counter}`, name);
  const all = { "package.json": JSON.stringify({ name, version, type: "module", exports: "./src/index.js", scripts: { test: "node --test" } }), "src/index.js": "export const v = 1;\n", ...files };
  for (const [file, content] of Object.entries(all)) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), content); }
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]);
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "init");
  return dir;
}
const gitOut = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const refOf = (dir: string, branch: string) => { try { return gitOut(dir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`); } catch { return undefined; } };
const fixture = (w: any, edits: { path: string; content: string }[]) => { w.spec.execution.preferredHarness = "fixture"; w.spec.execution.fallbackHarnesses = ["fixture"]; w.spec.execution.fixture = { edits }; };
const manifest = (name: string, version: string, extra: object = {}) => JSON.stringify({ name, version, type: "module", exports: "./src/index.js", scripts: { test: "node --test" }, ...extra });
const finished = (studio: any, id: string) => !["Running", "Provisioning", "Requested", "Checkpointing", "Verifying"].includes(studio.store.state.executions[id].state);

async function task(registry: { url: string }, names = ["api"], versions: Record<string, string> = {}) {
  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const paths: Record<string, string> = {}, ids: string[] = [];
  for (const name of names) { paths[name] = makeRepo(name); const repo = await studio.registerRepository(paths[name], name, {}); await studio.inspectRepository(repo.id); ids.push(repo.id); }
  const ini = await studio.createInitiative("Ship new versions", "Release new versions of the packages", ids, "feature");
  const plan = await studio.planInitiative(ini.id);
  const publish = { registry: registry.url, tokenEnv: "DEVSTUDIO_TEST_REGISTRY_TOKEN" };
  for (const [i, w] of plan.packages.entries() as Iterable<[number, any]>) {
    const name = names[i];
    w.spec.scope = { writable: ["src/index.js"], protected: [] };
    await studio.setPublishing(plan.id, w.metadata.id, publish); // adds package.json to the scope and the version check to the acceptance criteria
    fixture(w, [{ path: "package.json", content: manifest(name, versions[name] ?? "1.0.1") }, { path: "src/index.js", content: "export const v = 2;\nexport const health = () => 'ok';\n" }]);
  }
  return { studio, paths, ids, ini, plan, branch: `devstudio/delivery/${ini.id.toLowerCase()}` };
}
async function runAll(t: Awaited<ReturnType<typeof task>>) {
  t.studio.approvePlan(t.plan.id);
  for (const w of t.plan.packages) {
    const ex = await t.studio.engine.dispatch(t.plan.id, w.metadata.id, { network: "approved-registry" });
    await waitFor(() => finished(t.studio, ex.executionId), 120_000);
    assert.equal(t.studio.store.state.executions[ex.executionId].state, "Succeeded", t.studio.store.state.executions[ex.executionId].error);
  }
}
const deliver = async (t: Awaited<ReturnType<typeof task>>) => {
  const app = Fastify(); await registerRoutes(app, t.studio);
  const res = await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: t.ini.id } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<any>();
};
const mine = (t: Awaited<ReturnType<typeof task>>) => Object.values(t.studio.store.state.batches).filter(b => b.initiativeId === t.ini.id);
const settled = (t: Awaited<ReturnType<typeof task>>) => waitFor(() => mine(t).length > 0 && mine(t).every(b => ["published", "failed", "conflict", "rolled-back", "validated"].includes(b.state)) &&
  Object.values(t.studio.store.state.deliveryGroups).filter(g => g.initiativeId === t.ini.id).every(g => ["published", "failed", "rolled-back", "partial"].includes(g.state)), 120_000);

test("a delivered package reaches the registry, and the next step is told which version to install", { timeout: 300_000 }, async () => {
  const registry = await startRegistry();
  try {
    const studio = await createPlatform({ dataDir: DATA, reconcile: false });
    const apiPath = makeRepo("api"), webPath = makeRepo("web", "1.0.0");
    const api = await studio.registerRepository(apiPath, "api", {}), web = await studio.registerRepository(webPath, "web", {});
    await studio.inspectRepository(api.id); await studio.inspectRepository(web.id);
    const ini = await studio.createInitiative("Health", "Add health to api and use it in web", [api.id, web.id], "feature");
    const plan = await studio.planInitiative(ini.id);
    const [producer, consumer] = plan.packages;
    producer.spec.publish = { registry: registry.url, tokenEnv: "DEVSTUDIO_TEST_REGISTRY_TOKEN" };
    producer.spec.scope = { writable: ["package.json", "src/index.js"], protected: [] };
    fixture(producer, [{ path: "package.json", content: manifest("api", "1.0.1") }, { path: "src/index.js", content: "export const health = () => 'ok';\n" }]);
    consumer.spec.dependencies = [{ package: producer.metadata.id, kind: "artifact", condition: "integrated" }];
    consumer.spec.scope = { writable: ["package.json", "src/status.js", "test/status.test.js"], protected: [] };
    consumer.spec.verifyCommand = `npm install --registry ${registry.url} --no-audit --no-fund >/dev/null 2>&1 && npm test`;
    fixture(consumer, [
      { path: "web/package.json", content: manifest("web", "1.0.0", { dependencies: { api: "1.0.1" } }) },
      { path: "web/src/status.js", content: "import { health } from 'api';\nexport const status = () => health();\n" },
      { path: "web/test/status.test.js", content: "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { status } from '../src/status.js';\ntest('status', () => assert.equal(status(), 'ok'));\n" },
    ]);
    studio.approvePlan(plan.id);
    const state = (id: string) => studio.store.state.packageStates[packageKey(plan.id, id)]?.state;
    const first = await studio.engine.dispatch(plan.id, producer.metadata.id, { network: "approved-registry" });
    await waitFor(() => finished(studio, first.executionId), 120_000);
    const t = { studio, ini, plan } as any;
    const app = Fastify(); await registerRoutes(app, studio);
    await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: ini.id } });
    await waitFor(() => state(producer.metadata.id) === "Delivered", 120_000);
    assert.deepEqual(Object.keys(registry.docs.get("api")?.versions ?? {}), ["1.0.1"], "published to the registry");
    const record = Object.values(studio.store.state.deliveries).find(d => d.package)!;
    assert.deepEqual([record.package!.name, record.package!.version, record.package!.state], ["api", "1.0.1", "published"]);
    assert.match(record.detail, /published api@1\.0\.1/);
    assert.equal(JSON.stringify(studio.store.state).includes(TOKEN), false, "the credential is never stored");
    const summary = (await app.inject({ method: "GET", url: `/api/initiatives/${ini.id}/summary` })).json<any>();
    assert.deepEqual(summary.published, [{ name: "api", version: "1.0.1", registry: registry.url }], "the task summary says what was published");

    const second = await studio.engine.dispatch(plan.id, consumer.metadata.id, { network: "approved-registry" });
    await waitFor(() => finished(studio, second.executionId), 120_000);
    const done = studio.store.state.executions[second.executionId];
    assert.equal(done.state, "Succeeded", done.error);
    assert.deepEqual(done.dependencyInputs?.[0].upstream?.package, { name: "api", version: "1.0.1", registry: registry.url }, "the step was told exactly what to install");
    await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: ini.id } });
    await waitFor(() => state(consumer.metadata.id) === "Delivered", 120_000);
    assert.match(gitOut(webPath, "show", `devstudio/delivery/${ini.id.toLowerCase()}:package.json`), /"api":\s*"1\.0\.1"/);
    void t;
  } finally { await registry.close(); }
});

test("a version that is already on the registry stops the delivery before anything is delivered", { timeout: 300_000 }, async () => {
  const registry = await startRegistry();
  try {
    const t = await task(registry);
    await runAll(t);
    registry.docs.set("api", { name: "api", versions: { "1.0.1": { name: "api", version: "1.0.1", dist: {} } }, "dist-tags": { latest: "1.0.1" }, _rev: "1-x" });
    await deliver(t); await settled(t);
    const batch = mine(t)[0];
    assert.equal(batch.state, "failed");
    assert.equal(refOf(t.paths.api, t.branch), undefined, "nothing was delivered");
    assert.equal(t.studio.store.state.packageStates[packageKey(t.plan.id, t.plan.packages[0].metadata.id)].state, "IntegrationQueued");
  } finally { await registry.close(); }
});

test("a missing credential is reported before delivery, never after", { timeout: 300_000 }, async () => {
  const registry = await startRegistry();
  try {
    const t = await task(registry);
    await runAll(t);
    const saved = process.env.DEVSTUDIO_TEST_REGISTRY_TOKEN; delete process.env.DEVSTUDIO_TEST_REGISTRY_TOKEN;
    try { await deliver(t); await settled(t); } finally { process.env.DEVSTUDIO_TEST_REGISTRY_TOKEN = saved; }
    assert.equal(mine(t)[0].state, "failed");
    assert.equal(refOf(t.paths.api, t.branch), undefined);
    assert.equal(registry.docs.size, 0);
  } finally { await registry.close(); }
});

test("when the registry refuses the second package, the first is taken down and every branch is undone", { timeout: 300_000 }, async () => {
  const registry = await startRegistry({ refuse: ["web"] });
  try {
    const t = await task(registry, ["api", "web"]);
    await runAll(t);
    const batches = await deliver(t);
    assert.equal(batches.length, 2);
    await settled(t);
    const group = t.studio.store.state.deliveryGroups[batches[0].groupId];
    assert.equal(group.state, "rolled-back", group.detail);
    assert.match(group.detail, /web@1\.0\.1 could not be published to the registry/);
    assert.equal(registry.docs.has("api"), false, "the package that did go out was taken back down");
    assert.ok(registry.log.some(line => line.startsWith("PUT /api")) && registry.log.some(line => line.startsWith("DELETE /api")));
    assert.equal(refOf(t.paths.api, t.branch), undefined);
    assert.equal(refOf(t.paths.web, t.branch), undefined);
    const records = Object.values(t.studio.store.state.deliveries).filter(r => mine(t).some(b => b.id === r.batchId));
    assert.ok(records.every(r => r.outcome === "rolled-back"));
    assert.ok(records.filter(r => r.package).every(r => r.package!.state !== "published"));
  } finally { await registry.close(); }
});

test("two packages in one task are published together, last, after both repositories are delivered", { timeout: 300_000 }, async () => {
  const registry = await startRegistry();
  try {
    const t = await task(registry, ["api", "web"]);
    await runAll(t);
    const batches = await deliver(t);
    await settled(t);
    const group = t.studio.store.state.deliveryGroups[batches[0].groupId];
    assert.equal(group.state, "published", group.detail);
    assert.deepEqual([...registry.docs.keys()].sort(), ["api", "web"]);
    assert.ok(refOf(t.paths.api, t.branch) && refOf(t.paths.web, t.branch));
  } finally { await registry.close(); }
});

test("a step that forgets to raise the version fails its own run, with a plain reason, instead of failing at delivery", { timeout: 300_000 }, async () => {
  const registry = await startRegistry();
  try {
    const t = await task(registry, ["api"], { api: "1.0.0" });
    assert.ok(t.plan.packages[0].spec.acceptance.includes("version_raised"));
    t.plan.packages[0].spec.execution.maxAttempts = 1;
    t.studio.approvePlan(t.plan.id);
    const ex = await t.studio.engine.dispatch(t.plan.id, t.plan.packages[0].metadata.id, { network: "approved-registry" });
    await waitFor(() => finished(t.studio, ex.executionId), 120_000);
    const done = t.studio.store.state.executions[ex.executionId];
    assert.equal(done.state, "Failed");
    const check = t.studio.artifacts.getJson<any>(done.evidenceRef!).acceptanceValidation.checks.find((c: any) => c.name === "version_raised");
    assert.equal(check.passed, false);
    assert.match(check.detail, /package\.json: 1\.0\.0 → 1\.0\.0 \(the version must be raised\)/);
    assert.equal(registry.docs.size, 0);
  } finally { await registry.close(); }
});

test("one step over two repositories can publish just the one that is a package", { timeout: 300_000 }, async () => {
  const registry = await startRegistry();
  try {
    const studio = await createPlatform({ dataDir: DATA, reconcile: false });
    const apiPath = makeRepo("api"), webPath = makeRepo("web", "1.0.0");
    const api = await studio.registerRepository(apiPath, "api", {}), web = await studio.registerRepository(webPath, "web", {});
    await studio.inspectRepository(api.id); await studio.inspectRepository(web.id);
    const ini = await studio.createInitiative("Health end to end", "Add health to api and show it in web", [api.id, web.id], "feature");
    const plan = await studio.planInitiative(ini.id);
    const [a, b] = plan.packages;
    a.spec.repositories = [{ ...a.spec.repositories[0], dir: "api", verifyCommand: a.spec.verifyCommand }, { ...b.spec.repositories[0], dir: "web", verifyCommand: b.spec.verifyCommand }];
    a.spec.scope = { writable: ["api/src/index.js", "web/src/status.js"], protected: [] };
    a.spec.verifyCommand = `(cd 'api' && ${a.spec.repositories[0].verifyCommand}) && (cd 'web' && ${a.spec.repositories[1].verifyCommand})`;
    plan.packages.splice(1, 1);
    const publish = { registry: registry.url, tokenEnv: "DEVSTUDIO_TEST_REGISTRY_TOKEN" };
    await assert.rejects(studio.setPublishing(plan.id, a.metadata.id, publish), /Choose which of this step's repositories/);
    await studio.setPublishing(plan.id, a.metadata.id, { ...publish, repositories: [api.id] });
    assert.deepEqual(a.spec.publish?.repositories, [api.id]);
    assert.ok(a.spec.scope.writable.includes("api/package.json") && !a.spec.scope.writable.includes("web/package.json"));
    fixture(a, [
      { path: "api/package.json", content: manifest("api", "1.0.1") },
      { path: "api/src/index.js", content: "export const health = () => 'ok';\n" },
      { path: "web/src/status.js", content: "export const status = () => 'ok';\n" },
    ]);
    studio.approvePlan(plan.id);
    const ex = await studio.engine.dispatch(plan.id, a.metadata.id, { network: "approved-registry" });
    await waitFor(() => finished(studio, ex.executionId), 120_000);
    const done = studio.store.state.executions[ex.executionId];
    assert.equal(done.state, "Succeeded", done.error);
    const check = studio.artifacts.getJson<any>(done.evidenceRef!).acceptanceValidation.checks.find((c: any) => c.name === "version_raised");
    assert.equal(check.passed, true);
    assert.equal(check.detail, "api/package.json: 1.0.0 → 1.0.1", "only the repository chosen as a package is checked");
    const app = Fastify(); await registerRoutes(app, studio);
    const res = await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: ini.id } });
    const batches = res.json<any[]>();
    assert.equal(batches.length, 2);
    await waitFor(() => studio.store.state.deliveryGroups[batches[0].groupId]?.state === "published", 120_000);
    assert.deepEqual([...registry.docs.keys()], ["api"], "web is part of the delivery but is not a package");
    const info = await studio.publishing(plan.id, a.metadata.id);
    assert.deepEqual(info.repositories.map(r => [r.name, r.selected]), [["api", true], ["web", false]]);
  } finally { await registry.close(); }
});
