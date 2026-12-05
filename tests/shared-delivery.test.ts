import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Fastify from "fastify";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { packageKey } from "../packages/persistence/store.ts";
import { compositeCommand } from "../packages/workspace-manager/composite.ts";

// A step that changes two repositories together is delivered the same way as two separate steps: one change per repository,
// checked together, published together or not at all. A step that built against another repository's code is checked with it.

const noopTest = "import { test } from 'node:test'; test('placeholder', () => {});\n";
let counter = 0;
function makeRepo(name: string, files: Record<string, string>) {
  const dir = join(DATA, `sd-${++counter}`, name);
  const manifest = JSON.stringify({ name, type: "module", scripts: { test: "node --test" } });
  for (const [file, content] of Object.entries({ "package.json": manifest, ...files })) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), content); }
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]);
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "init");
  return dir;
}
const gitOut = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const refOf = (dir: string, branch: string) => { try { return gitOut(dir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`); } catch { return undefined; } };
const fixture = (w: any, edits: { path: string; content: string }[]) => {
  w.spec.execution.preferredHarness = "fixture"; w.spec.execution.fallbackHarnesses = ["fixture"]; w.spec.execution.fixture = { edits };
};
const finished = (studio: any, id: string) => !["Running", "Provisioning", "Requested", "Checkpointing", "Verifying"].includes(studio.store.state.executions[id].state);

/** One step over api and web, run to "ready to deliver". */
async function togetherTask(extras?: (plan: any, shared: any, web: any) => any[], selfContained = false) {
  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const apiPath = makeRepo("api", { "src/version.js": "export const v = 1;\n", "test/version.test.js": noopTest });
  const webPath = makeRepo("web", { "src/app.js": "export const app = 1;\n", "test/app.test.js": noopTest });
  const api = await studio.registerRepository(apiPath, "api", {});
  const web = await studio.registerRepository(webPath, "web", {});
  await studio.inspectRepository(api.id); await studio.inspectRepository(web.id);
  const ini = await studio.createInitiative("Health end to end", "Add a health endpoint to api and a status helper to web that uses it", [api.id, web.id], "feature");
  const plan = await studio.planInitiative(ini.id);
  const [a, b] = plan.packages;
  a.spec.repositories = [{ ...a.spec.repositories[0], verifyCommand: a.spec.verifyCommand }, { ...b.spec.repositories[0], verifyCommand: b.spec.verifyCommand }];
  a.spec.title = "Health, end to end";
  a.spec.scope = { writable: ["api/src/health.js", "web/src/status.js", "web/test/status.test.js"], protected: [] };
  a.spec.verifyCommand = compositeCommand([{ dir: "api", command: a.spec.verifyCommand }, { dir: "web", command: b.spec.verifyCommand }]);
  fixture(a, [
    { path: "api/src/health.js", content: "export const health = () => 'ok';\n" },
    { path: "web/src/status.js", content: selfContained ? "export const status = () => 'ok';\n" : "import { health } from '../../api/src/health.js';\nexport const status = () => health();\n" },
    { path: "web/test/status.test.js", content: "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { status } from '../src/status.js';\ntest('status', () => assert.equal(status(), 'ok'));\n" },
  ]);
  plan.packages.splice(1, 1);
  const more = extras?.(plan, a, b) ?? [];
  plan.packages.push(...more);
  studio.approvePlan(plan.id);
  for (const w of [a, ...more]) {
    const ex = await studio.engine.dispatch(plan.id, w.metadata.id, { network: "approved-registry" });
    await waitFor(() => finished(studio, ex.executionId), 120_000);
    const done = studio.store.state.executions[ex.executionId];
    assert.equal(done.state, "Succeeded", done.error);
  }
  return { studio, api, web, apiPath, webPath, ini, plan, step: a, branch: `devstudio/delivery/${ini.id.toLowerCase()}` };
}

test("a step over two repositories is delivered to both together, and only then counts as delivered", { timeout: 240_000 }, async () => {
  const t = await togetherTask();
  const app = Fastify();
  await registerRoutes(app, t.studio);
  const res = await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: t.ini.id } });
  assert.equal(res.statusCode, 200, res.body);
  const batches = res.json<{ id: string; groupId?: string }[]>();
  assert.equal(batches.length, 2, "one batch per repository the step changed");
  assert.ok(batches[0].groupId && batches[0].groupId === batches[1].groupId);
  await waitFor(() => ["published", "failed", "rolled-back", "partial"].includes(t.studio.store.state.deliveryGroups[batches[0].groupId!].state), 120_000);
  const group = t.studio.store.state.deliveryGroups[batches[0].groupId!];
  assert.equal(group.state, "published", group.detail);
  assert.match(gitOut(t.apiPath, "show", `${t.branch}:src/health.js`), /health/);
  assert.match(gitOut(t.webPath, "show", `${t.branch}:src/status.js`), /health/);
  assert.equal(t.studio.store.state.packageStates[packageKey(t.plan.id, t.step.metadata.id)].state, "Delivered");
  assert.equal(t.studio.store.state.initiatives[t.ini.id].status, "delivered");
  // the combined check really did run in both repositories' directories
  const checks = batches.flatMap(b => t.studio.store.state.batches[b.id].steps).filter(s => s.step === "validate");
  assert.ok(checks.length >= 2 && checks.every(c => c.ok), JSON.stringify(checks));
});

test("when one repository cannot be delivered, neither is, and the step stays ready to deliver", { timeout: 240_000 }, async () => {
  const t = await togetherTask();
  const app = Fastify();
  await registerRoutes(app, t.studio);
  const lock = join(t.webPath, ".git/refs/heads", `${t.branch}.lock`); // makes publishing to web fail after api has been published
  mkdirSync(dirname(lock), { recursive: true }); writeFileSync(lock, "");
  const res = await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: t.ini.id } });
  const batches = res.json<{ id: string; groupId?: string }[]>();
  await waitFor(() => ["published", "failed", "rolled-back", "partial"].includes(t.studio.store.state.deliveryGroups[batches[0].groupId!].state), 120_000);
  const group = t.studio.store.state.deliveryGroups[batches[0].groupId!];
  assert.equal(group.state, "rolled-back", group.detail);
  assert.equal(refOf(t.apiPath, t.branch), undefined, "the repository that was published first was put back");
  assert.equal(refOf(t.webPath, t.branch), undefined);
  assert.equal(t.studio.store.state.packageStates[packageKey(t.plan.id, t.step.metadata.id)].state, "IntegrationQueued", "the step is not marked delivered");
  assert.notEqual(t.studio.store.state.initiatives[t.ini.id].status, "delivered");
});

test("a step that built against another repository's code is checked with it at delivery", { timeout: 240_000 }, async () => {
  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const api = await studio.registerRepository(makeRepo("api", { "src/version.js": "export const v = 1;\n", "test/version.test.js": noopTest }), "api", {});
  const webPath = makeRepo("web", { "src/app.js": "export const app = 1;\n", "test/app.test.js": noopTest });
  const web = await studio.registerRepository(webPath, "web", {});
  await studio.inspectRepository(api.id); await studio.inspectRepository(web.id);
  const ini = await studio.createInitiative("Health", "Add health to api and show it in web", [api.id, web.id], "feature");
  const plan = await studio.planInitiative(ini.id);
  const [producer, consumer] = plan.packages;
  consumer.spec.dependencies = [{ package: producer.metadata.id, kind: "artifact", condition: "integrated" }];
  fixture(producer, [{ path: "src/health.js", content: "export const health = () => 'ok';\n" }]);
  producer.spec.scope = { writable: ["src/health.js"], protected: [] };
  // only passes when the producer's new file sits beside the consumer's repository
  consumer.spec.verifyCommand = `node --input-type=module -e "import('../api/src/health.js').then(m => process.exit(m.health() === 'ok' ? 0 : 1)).catch(() => process.exit(2))"`;
  fixture(consumer, [{ path: "web/src/status.js", content: "export const status = () => 'up';\n" }]);
  consumer.spec.scope = { writable: ["src/status.js"], protected: [] };
  studio.approvePlan(plan.id);
  const state = (id: string) => studio.store.state.packageStates[packageKey(plan.id, id)]?.state;
  await studio.engine.dispatch(plan.id, producer.metadata.id, { network: "approved-registry" });
  await waitFor(() => state(producer.metadata.id) === "IntegrationQueued", 120_000);
  const app = Fastify();
  await registerRoutes(app, studio);
  const first = await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: ini.id } });
  assert.equal(first.statusCode, 200, first.body);
  await waitFor(() => state(producer.metadata.id) === "Delivered", 120_000);

  const ex = await studio.engine.dispatch(plan.id, consumer.metadata.id, { network: "approved-registry" });
  await waitFor(() => finished(studio, ex.executionId), 120_000);
  assert.equal(studio.store.state.executions[ex.executionId].state, "Succeeded", studio.store.state.executions[ex.executionId].error);
  const second = await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: ini.id } });
  assert.equal(second.statusCode, 200, second.body);
  await waitFor(() => state(consumer.metadata.id) === "Delivered" || Object.values(studio.store.state.batches).some(b => b.state === "failed"), 120_000);
  const batch = Object.values(studio.store.state.batches).find(b => b.changeSetIds.some(id => studio.store.state.changeSets[id].workPackageId === consumer.metadata.id))!;
  assert.equal(batch.state, "published", JSON.stringify(batch.steps));
  assert.equal(state(consumer.metadata.id), "Delivered");
  assert.match(gitOut(webPath, "show", `devstudio/delivery/${ini.id.toLowerCase()}:src/status.js`), /up/);
  assert.ok(batch.steps.some(s => s.step === "validate" && s.ok), "the consumer's check passed with the producer's code mounted");
});

test("each repository can pass its own check and the pair still be stopped before anything is published", { timeout: 300_000 }, async () => {
  const t = await togetherTask((plan, shared, web) => {
    // two more steps, one per repository. Alone, each passes; together the web test fails because api now says "off".
    const apiExtra = structuredClone(plan.packages[0]);
    apiExtra.metadata.id = "WP-90"; apiExtra.spec.title = "Add a flag to api"; apiExtra.spec.repositories = [structuredClone(shared.spec.repositories[0])];
    delete apiExtra.spec.repositories[0].dir; delete apiExtra.spec.repositories[0].verifyCommand;
    apiExtra.spec.verifyCommand = shared.spec.repositories[0].verifyCommand;
    apiExtra.spec.scope = { writable: ["src/flag.js"], protected: [] };
    fixture(apiExtra, [{ path: "src/flag.js", content: "export const flag = 'off';\n" }]);
    const webExtra = structuredClone(web);
    webExtra.metadata.id = "WP-91"; webExtra.spec.title = "Honour the api flag in web";
    webExtra.spec.scope = { writable: ["test/flag.test.js"], protected: [] };
    fixture(webExtra, [{ path: "test/flag.test.js", content:
      "import { test } from 'node:test'; import assert from 'node:assert/strict';\n" +
      "test('flag', async () => { const flag = await import('../../api/src/flag.js').then(m => m.flag, () => 'on'); assert.equal(flag, 'on'); });\n" }]);
    return [apiExtra, webExtra];
  }, true);
  const app = Fastify();
  await registerRoutes(app, t.studio);
  const res = await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: t.ini.id } });
  const batches = res.json<{ id: string; groupId?: string }[]>();
  assert.equal(batches.length, 2);
  await waitFor(() => ["published", "failed", "rolled-back", "partial"].includes(t.studio.store.state.deliveryGroups[batches[0].groupId!].state), 180_000);
  const group = t.studio.store.state.deliveryGroups[batches[0].groupId!];
  assert.equal(group.state, "failed", group.detail);
  assert.match(group.detail, /combined as they will be delivered/);
  assert.match(group.detail, /Nothing was delivered/);
  assert.equal(refOf(t.apiPath, t.branch), undefined);
  assert.equal(refOf(t.webPath, t.branch), undefined);
  assert.equal(t.studio.store.state.packageStates[packageKey(t.plan.id, t.step.metadata.id)].state, "IntegrationQueued");
});

test("a consumer can depend on the producer's new code as a package, with no registry, and is delivered with that dependency", { timeout: 240_000 }, async () => {
  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const api = await studio.registerRepository(makeRepo("api", { "package.json": JSON.stringify({ name: "api", version: "1.0.0", type: "module", exports: "./src/index.js", scripts: { test: "node --test" } }), "src/index.js": "export const version = 1;\n", "test/index.test.js": noopTest }), "api", {});
  const webPath = makeRepo("web", { "src/app.js": "export const app = 1;\n", "test/app.test.js": noopTest });
  const web = await studio.registerRepository(webPath, "web", {});
  await studio.inspectRepository(api.id); await studio.inspectRepository(web.id);
  const ini = await studio.createInitiative("Use the new api", "Api gets a health function; web uses it as a package", [api.id, web.id], "feature");
  const plan = await studio.planInitiative(ini.id);
  const [producer, consumer] = plan.packages;
  consumer.spec.dependencies = [{ package: producer.metadata.id, kind: "artifact", condition: "integrated" }];
  fixture(producer, [{ path: "src/index.js", content: "export const version = 1;\nexport const health = () => 'ok';\n" }]);
  producer.spec.scope = { writable: ["src/index.js"], protected: [] };
  // web declares api as a local package; installing it links the producer's code, exactly as a published version would resolve
  const pkg = JSON.stringify({ name: "web", type: "module", scripts: { test: "node --test" }, dependencies: { api: "file:../api" } });
  consumer.spec.scope = { writable: ["package.json", "src/status.js", "test/status.test.js"], protected: [] };
  consumer.spec.verifyCommand = "npm install --offline --no-audit --no-fund >/dev/null 2>&1 && npm test";
  fixture(consumer, [
    { path: "web/package.json", content: pkg },
    { path: "web/src/status.js", content: "import { health } from 'api';\nexport const status = () => health();\n" },
    { path: "web/test/status.test.js", content: "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { status } from '../src/status.js';\ntest('status', () => assert.equal(status(), 'ok'));\n" },
  ]);
  studio.approvePlan(plan.id);
  const state = (id: string) => studio.store.state.packageStates[packageKey(plan.id, id)]?.state;
  await studio.engine.dispatch(plan.id, producer.metadata.id, { network: "approved-registry" });
  await waitFor(() => state(producer.metadata.id) === "IntegrationQueued", 120_000);
  const app = Fastify();
  await registerRoutes(app, studio);
  await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: ini.id } });
  await waitFor(() => state(producer.metadata.id) === "Delivered", 120_000);
  const ex = await studio.engine.dispatch(plan.id, consumer.metadata.id, { network: "approved-registry" });
  await waitFor(() => finished(studio, ex.executionId), 120_000);
  const done = studio.store.state.executions[ex.executionId];
  assert.equal(done.state, "Succeeded", done.error);
  await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: ini.id } });
  await waitFor(() => state(consumer.metadata.id) === "Delivered" || Object.values(studio.store.state.batches).some(b => b.state === "failed"), 120_000);
  assert.equal(state(consumer.metadata.id), "Delivered", JSON.stringify(Object.values(studio.store.state.batches).map(b => b.steps)));
  const branch = `devstudio/delivery/${ini.id.toLowerCase()}`;
  assert.match(gitOut(webPath, "show", `${branch}:package.json`), /"api":\s*"file:\.\.\/api"/);
  assert.equal(refOf(studio.store.state.repositories[api.id].path, branch) !== undefined, true, "the producer was delivered in its own repository");
});
