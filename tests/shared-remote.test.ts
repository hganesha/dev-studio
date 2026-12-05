import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Fastify from "fastify";
import { ROOT } from "../packages/common/fsutil.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { packageKey } from "../packages/persistence/store.ts";
import { compositeCommand } from "../packages/workspace-manager/composite.ts";

// A step that changes two repositories together runs on a remote runner like any other step: the shared workspace is shipped
// there, the agent and the checks run there, and the result comes back as one change per repository, delivered together.

const noopTest = "import { test } from 'node:test'; test('placeholder', () => {});\n";
let counter = 0;
function makeRepo(name: string, files: Record<string, string>) {
  const dir = join(DATA, `sr-${++counter}`, name);
  const manifest = JSON.stringify({ name, type: "module", scripts: { test: "node --test" } });
  for (const [file, content] of Object.entries({ "package.json": manifest, ...files })) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), content); }
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]);
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "init");
  return dir;
}
const gitOut = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

async function startRunner(studio: Awaited<ReturnType<typeof createPlatform>>, runnerId: string) {
  const token = `synthetic_runner_token_for_loopback_only_${runnerId}`;
  const api = Fastify();
  installAccess(api, parseCredentials([{ id: runnerId, role: "runner", runnerId, token }]));
  await registerRoutes(api, studio);
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  const child = spawn(process.execPath, ["--import", "tsx", "apps/runner-daemon/src/daemon.ts", "--api", address + "/api", "--id", runnerId, "--jobs", "--runtime", "native"],
    { cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, DEVSTUDIO_TOKEN: token }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout!.on("data", d => { output += d; }); child.stderr!.on("data", d => { output += d; });
  const exit = once(child, "exit");
  await waitFor(() => studio.remoteJobs.available(runnerId) || child.exitCode !== null, 12_000, 50);
  assert.equal(studio.remoteJobs.available(runnerId), true, output);
  return { output: () => output, close: async () => { child.kill("SIGTERM"); await exit; await api.close(); } };
}
const finished = (studio: Awaited<ReturnType<typeof createPlatform>>, id: string) => ["Failed", "Succeeded", "Cancelled"].includes(studio.store.state.executions[id].state);
/** Only the runner's copy of a workspace carries the runner's identity, so this check passes only when run there. */
const onRunner = (runnerId: string, root: string) => `test "$(cat ${root}/.devstudio/runner-id)" = ${runnerId}`;

test("a step across two repositories runs on a remote runner and is delivered as one change per repository", { timeout: 240_000 }, async () => {
  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const runnerId = "shared-runner";
  const runner = await startRunner(studio, runnerId);
  try {
    const apiPath = makeRepo("api", { "src/version.js": "export const v = 1;\n", "test/version.test.js": noopTest });
    const webPath = makeRepo("web", { "src/app.js": "export const app = 1;\n", "test/app.test.js": noopTest });
    const a = await studio.registerRepository(apiPath, "api", {});
    const b = await studio.registerRepository(webPath, "web", {});
    await studio.inspectRepository(a.id); await studio.inspectRepository(b.id);
    const ini = await studio.createInitiative("Health end to end", "Add a health endpoint to api and a status helper to web that uses it", [a.id, b.id], "feature");
    const plan = await studio.planInitiative(ini.id);
    const [one, two] = plan.packages;
    one.spec.repositories = [{ ...one.spec.repositories[0], dir: "api", verifyCommand: "npm test" }, { ...two.spec.repositories[0], dir: "web", verifyCommand: "npm test" }];
    one.spec.title = "Health, end to end";
    one.spec.scope = { writable: ["api/src/health.js", "web/src/status.js", "web/test/status.test.js"], protected: [] };
    one.spec.verifyCommand = compositeCommand([{ dir: "api", command: `${onRunner(runnerId, "..")} && npm test` }, { dir: "web", command: `${onRunner(runnerId, "..")} && npm test` }]);
    one.spec.execution.preferredHarness = "fixture"; one.spec.execution.fallbackHarnesses = ["fixture"]; one.spec.execution.maxAttempts = 1;
    one.spec.execution.fixture = { edits: [
      { path: "api/src/health.js", content: "export const health = () => 'ok';\n" },
      { path: "web/src/status.js", content: "import { health } from '../../api/src/health.js';\nexport const status = () => health();\n" },
      { path: "web/test/status.test.js", content: "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { status } from '../src/status.js';\ntest('status', () => assert.equal(status(), 'ok'));\n" },
    ] };
    plan.packages.splice(1, 1);
    studio.approvePlan(plan.id);

    const ex = await studio.engine.dispatch(plan.id, one.metadata.id, { harness: "fixture", runnerId });
    await waitFor(() => finished(studio, ex.executionId), 120_000, 50);
    const done = studio.store.state.executions[ex.executionId];
    assert.equal(done.state, "Succeeded", (done.error ?? "") + "\n" + runner.output());
    assert.equal(done.pid, -1, "the runner owned the agent process");
    assert.equal(studio.store.state.leases[done.leaseId!].runnerId, runnerId);
    assert.deepEqual(done.workspaceMembers?.map(m => m.dir).sort(), ["api", "web"]);

    const parts = Object.values(studio.store.state.changeSets).filter(cs => cs.derivedFrom === done.changeSetId);
    assert.deepEqual(parts.map(cs => [cs.repositoryId, cs.changedFiles.sort()]).sort(), [
      [a.id, ["src/health.js"]], [b.id, ["src/status.js", "test/status.test.js"]],
    ].sort(), "one change set per repository, with paths relative to that repository");

    const app = Fastify();
    await registerRoutes(app, studio);
    const res = await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: ini.id } });
    assert.equal(res.statusCode, 200, res.body);
    const batches = res.json<{ id: string; groupId?: string }[]>();
    assert.equal(batches.length, 2, "one batch per repository the step changed");
    await waitFor(() => ["published", "failed", "rolled-back", "partial"].includes(studio.store.state.deliveryGroups[batches[0].groupId!].state), 120_000);
    const group = studio.store.state.deliveryGroups[batches[0].groupId!];
    assert.equal(group.state, "published", group.detail);
    const branch = `devstudio/delivery/${ini.id.toLowerCase()}`;
    assert.match(gitOut(apiPath, "show", `${branch}:src/health.js`), /health/);
    assert.match(gitOut(webPath, "show", `${branch}:src/status.js`), /health/);
    assert.equal(studio.store.state.packageStates[packageKey(plan.id, one.metadata.id)].state, "Delivered");
  } finally { await runner.close(); }
});

test("a step that builds against another repository's integrated code runs on a remote runner with that code mounted read-only", { timeout: 300_000 }, async () => {
  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const runnerId = "mount-runner";
  const runner = await startRunner(studio, runnerId);
  try {
    const api = await studio.registerRepository(makeRepo("api", { "src/version.js": "export const v = 1;\n", "test/version.test.js": noopTest }), "api", {});
    const webPath = makeRepo("web", { "src/app.js": "export const app = 1;\n", "test/app.test.js": noopTest });
    const web = await studio.registerRepository(webPath, "web", {});
    await studio.inspectRepository(api.id); await studio.inspectRepository(web.id);
    const ini = await studio.createInitiative("Health", "Add health to api and show it in web", [api.id, web.id], "feature");
    const plan = await studio.planInitiative(ini.id);
    const [producer, consumer] = plan.packages;
    const fixture = (w: any, edits: { path: string; content: string }[]) => {
      w.spec.execution.preferredHarness = "fixture"; w.spec.execution.fallbackHarnesses = ["fixture"]; w.spec.execution.maxAttempts = 1; w.spec.execution.fixture = { edits };
    };
    fixture(producer, [{ path: "src/health.js", content: "export const health = () => 'ok';\n" }]);
    producer.spec.scope = { writable: ["src/health.js"], protected: [] };
    consumer.spec.dependencies = [{ package: producer.metadata.id, kind: "artifact", condition: "integrated" }];
    // passes only on the runner, and only with the producer's integrated code beside the consumer's repository
    consumer.spec.verifyCommand = `${onRunner(runnerId, "..")} && node --input-type=module -e "import('../api/src/health.js').then(m => process.exit(m.health() === 'ok' ? 0 : 1)).catch(() => process.exit(2))"`;
    consumer.spec.scope = { writable: ["src/status.js"], protected: [] };
    fixture(consumer, [{ path: "web/src/status.js", content: "export const status = () => 'up';\n" }]);
    // the same step, but it also edits the mounted producer code: refused on the runner exactly as it would be locally
    const tamper = structuredClone(consumer);
    tamper.metadata.id = "WP-92"; tamper.spec.title = "Show health in web, editing api on the way";
    fixture(tamper, [{ path: "web/src/status.js", content: "export const status = () => 'up';\n" }, { path: "api/src/health.js", content: "export const health = () => 'changed';\n" }]);
    tamper.spec.verifyCommand = "true";
    plan.packages.push(tamper);
    studio.approvePlan(plan.id);
    const state = (id: string) => studio.store.state.packageStates[packageKey(plan.id, id)]?.state;

    await studio.engine.dispatch(plan.id, producer.metadata.id, { network: "approved-registry" });
    await waitFor(() => state(producer.metadata.id) === "IntegrationQueued", 120_000);
    const app = Fastify();
    await registerRoutes(app, studio);
    const first = await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: ini.id } });
    assert.equal(first.statusCode, 200, first.body);
    await waitFor(() => state(producer.metadata.id) === "Delivered", 120_000);

    const bad = await studio.engine.dispatch(plan.id, tamper.metadata.id, { harness: "fixture", runnerId });
    await waitFor(() => finished(studio, bad.executionId), 120_000, 50);
    const refused = studio.store.state.executions[bad.executionId];
    assert.equal(refused.state, "Failed", runner.output());
    assert.equal(studio.store.state.leases[refused.leaseId!].runnerId, runnerId);
    const violation = studio.ledger.query({ executionId: bad.executionId }).find(e => e.eventType === "change.scope.violation");
    assert.match(JSON.stringify(violation?.payload), /api\/src\/health\.js/, "the change to the mounted code is a scope violation");

    const ex = await studio.engine.dispatch(plan.id, consumer.metadata.id, { harness: "fixture", runnerId });
    await waitFor(() => finished(studio, ex.executionId), 120_000, 50);
    const done = studio.store.state.executions[ex.executionId];
    assert.equal(done.state, "Succeeded", (done.error ?? "") + "\n" + runner.output());
    assert.equal(studio.store.state.leases[done.leaseId!].runnerId, runnerId);
    assert.deepEqual(done.workspaceMembers?.map(m => [m.dir, m.access]).sort(), [["api", "read"], ["web", "write"]]);
    const parts = Object.values(studio.store.state.changeSets).filter(cs => cs.derivedFrom === done.changeSetId);
    assert.deepEqual(parts.map(cs => [cs.repositoryId, cs.changedFiles]), [[web.id, ["src/status.js"]]], "only the writable repository has a change");

    const second = await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: ini.id } });
    assert.equal(second.statusCode, 200, second.body);
    await waitFor(() => state(consumer.metadata.id) === "Delivered" || Object.values(studio.store.state.batches).some(b => b.state === "failed"), 120_000);
    const batch = Object.values(studio.store.state.batches).find(b => b.changeSetIds.some(id => studio.store.state.changeSets[id].workPackageId === consumer.metadata.id))!;
    assert.equal(batch.state, "published", JSON.stringify(batch.steps));
    assert.match(gitOut(webPath, "show", `devstudio/delivery/${ini.id.toLowerCase()}:src/status.js`), /up/);
  } finally { await runner.close(); }
});
