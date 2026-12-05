import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { packageKey } from "../packages/persistence/store.ts";
import { directoryNames, repositoryDirectories } from "../packages/common/names.ts";
import { buildComposite, compositeCommand, inSharedWorkspace, splitComposite, type CompositeMember } from "../packages/workspace-manager/composite.ts";
import { renderTaskBrief } from "../adapters/harness-common/base.ts";

let counter = 0;
function makeRepo(name: string, files: Record<string, string>) {
  const dir = join(DATA, `shared-${++counter}`, name);
  const manifest = JSON.stringify({ name, type: "module", scripts: { test: "node --test" } });
  for (const [file, content] of Object.entries({ "package.json": manifest, ...files })) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), content); }
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]).toString().trim();
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "init");
  return { dir, head: git("rev-parse", "HEAD") };
}
const noopTest = "import { test } from 'node:test'; test('placeholder', () => {});\n";

// ───────── the shared workspace on its own ─────────

test("repository directories are path-safe, unique and follow the task's order", () => {
  assert.deepEqual(directoryNames(["api", "api", "../evil", ".hidden", "a b", ""]), ["api", "api-2", "__evil", "_hidden", "a_b", "repo"]);
  assert.deepEqual(repositoryDirectories([{ id: "R1", name: "web" }, { id: "R2", name: "web" }]), { R1: "web", R2: "web-2" });
});

test("a shared workspace has one directory per repository and a reproducible commit", async () => {
  const api = makeRepo("api", { "src/version.js": "export const v = 1;\n" }), web = makeRepo("web", { "src/app.js": "export const app = 1;\n" });
  const members: CompositeMember[] = [
    { repositoryId: "A", name: "api", dir: "api", access: "write", commit: api.head, sourcePath: api.dir },
    { repositoryId: "W", name: "web", dir: "web", access: "read", commit: web.head, sourcePath: web.dir },
  ];
  const first = await buildComposite(join(DATA, "composite-a"), members);
  assert.ok(existsSync(join(first.path, "api/src/version.js")) && existsSync(join(first.path, "web/src/app.js")));
  const again = await buildComposite(join(DATA, "composite-b"), [...members].reverse());
  assert.equal(again.commit, first.commit, "the same inputs always give the same baseline, so a retry restores onto an identical tree");
});

test("a shared-workspace result is split into one commit per writable repository, and untouched ones produce nothing", async () => {
  const api = makeRepo("api", { "src/version.js": "export const v = 1;\n" }), web = makeRepo("web", { "src/app.js": "export const app = 1;\n" }), lib = makeRepo("lib", { "index.js": "export {};\n" });
  const members: CompositeMember[] = [
    { repositoryId: "A", name: "api", dir: "api", access: "write", commit: api.head, sourcePath: api.dir },
    { repositoryId: "W", name: "web", dir: "web", access: "write", commit: web.head, sourcePath: web.dir },
    { repositoryId: "L", name: "lib", dir: "lib", access: "read", commit: lib.head, sourcePath: lib.dir },
  ];
  const shared = await buildComposite(join(DATA, "composite-split"), members);
  writeFileSync(join(shared.path, "api/src/health.js"), "export const health = () => 'ok';\n");
  execFileSync("git", ["-C", shared.path, "add", "-A"]);
  const result = execFileSync("git", ["-C", shared.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "change"]) && execFileSync("git", ["-C", shared.path, "rev-parse", "HEAD"]).toString().trim();
  const parts = await splitComposite(shared.path, result, members, join(DATA, "members-split"), "WP-01: health");
  assert.deepEqual(parts.map(p => [p.member.name, p.files]), [["api", ["src/health.js"]]], "web did not change and lib is read-only");
  const tree = execFileSync("git", ["-C", parts[0].path, "ls-tree", "-r", "--name-only", parts[0].commit]).toString().split("\n").filter(Boolean).sort();
  assert.deepEqual(tree, ["package.json", "src/health.js", "src/version.js"], "the commit holds api's own tree, with no directory prefix");
  assert.equal(execFileSync("git", ["-C", parts[0].path, "rev-parse", `${parts[0].commit}^`]).toString().trim(), api.head, "and sits on api's own baseline");
});

test("a step is re-expressed relative to the shared workspace, protecting read-only members", () => {
  const wp: any = { metadata: { id: "WP-02" }, spec: { repositories: [{ id: "W", baseline: "x" }], verifyCommand: "npm test", scope: { writable: ["src/**"], protected: ["package.json"] } } };
  const members: CompositeMember[] = [
    { repositoryId: "W", name: "web", dir: "web", access: "write", commit: "x", sourcePath: "/x" },
    { repositoryId: "A", name: "api", dir: "api", access: "read", commit: "y", sourcePath: "/y" },
  ];
  const shared = inSharedWorkspace(wp, { repositoryId: "SHARED", commit: "c", snapshotId: "S" }, members);
  assert.deepEqual(shared.spec.scope, { writable: ["web/src/**"], protected: ["web/package.json", "api/**"] });
  assert.equal(shared.spec.verifyCommand, "(cd 'web' && npm test)");
  assert.deepEqual(shared.spec.repositories, [{ id: "SHARED", baseline: "c", snapshotId: "S" }]);
  assert.equal(wp.spec.scope.writable[0], "src/**", "the approved step itself is not modified");
  assert.equal(compositeCommand([{ dir: "a b", command: "make" }, { dir: "c" }]), "(cd 'a b' && make)");
  assert.equal(compositeCommand([{ dir: "a" }]), undefined);
});

test("the agent's brief says where each repository is and which is read-only", () => {
  const brief = renderTaskBrief({ workPackage: { metadata: { id: "WP-01", revision: 1 }, spec: { title: "t", objective: "o", repositories: [{}], scope: { writable: ["web/**"], protected: ["api/**"] } } },
    workspaceLayout: [{ dir: "web", repository: "web", access: "write" }, { dir: "api", repository: "api", access: "read" }],
    codingStandards: [], acceptanceCriteria: [] } as any);
  assert.match(brief, /## Workspace layout/);
  assert.match(brief, /- web\/ — repository web \(you may change it\)/);
  assert.match(brief, /- api\/ — repository api \(read-only: work that is already merged/);
});

// ───────── through the engine ─────────

async function setup() {
  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const api = await studio.registerRepository(makeRepo("api", { "src/version.js": "export const v = 1;\n", "test/version.test.js": noopTest }).dir, "api", {});
  const web = await studio.registerRepository(makeRepo("web", { "src/app.js": "export const app = 1;\n", "test/app.test.js": noopTest }).dir, "web", {});
  await studio.inspectRepository(api.id); await studio.inspectRepository(web.id);
  return { studio, api, web };
}
const fixture = (w: any, edits: { path: string; content: string }[]) => {
  w.spec.execution.preferredHarness = "fixture"; w.spec.execution.fallbackHarnesses = ["fixture"]; w.spec.execution.fixture = { edits };
};

test("one step changes a service and its client together, verifies both, and records one change per repository", { timeout: 180_000 }, async () => {
  const { studio, api, web } = await setup();
  const ini = await studio.createInitiative("Health end to end", "Add a health endpoint to api and a status helper to web that uses it", [api.id, web.id], "feature");
  const plan = await studio.planInitiative(ini.id);
  assert.equal(plan.packages.length, 2, "the standard planner makes one step per repository");
  // express it as ONE step over both repositories: scope is prefixed with each repository's directory
  const [a, b] = plan.packages;
  a.spec.repositories = [{ ...a.spec.repositories[0], verifyCommand: a.spec.verifyCommand }, { ...b.spec.repositories[0], verifyCommand: b.spec.verifyCommand }];
  a.spec.title = "Health, end to end";
  a.spec.scope = { writable: ["api/src/health.js", "web/src/status.js", "web/test/status.test.js"], protected: [] };
  a.spec.verifyCommand = compositeCommand([{ dir: "api", command: a.spec.verifyCommand }, { dir: "web", command: b.spec.verifyCommand }]);
  fixture(a, [
    { path: "api/src/health.js", content: "export const health = () => 'ok';\n" },
    { path: "web/src/status.js", content: "import { health } from '../../api/src/health.js';\nexport const status = () => health();\n" },
    { path: "web/test/status.test.js", content: "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { status } from '../src/status.js';\ntest('status', () => assert.equal(status(), 'ok'));\n" },
  ]);
  plan.packages.splice(1, 1);
  studio.approvePlan(plan.id);
  assert.deepEqual(studio.engine.readiness(plan.id).filter(r => r.ready).map(r => r.packageId), [a.metadata.id]);
  const ex = await studio.engine.dispatch(plan.id, a.metadata.id, { network: "approved-registry" });
  await waitFor(() => studio.store.state.executions[ex.executionId].state !== "Running" && studio.store.state.executions[ex.executionId].state !== "Provisioning" && studio.store.state.executions[ex.executionId].state !== "Requested" && studio.store.state.executions[ex.executionId].state !== "Checkpointing" && studio.store.state.executions[ex.executionId].state !== "Verifying", 120_000);
  const done = studio.store.state.executions[ex.executionId];
  assert.equal(done.state, "Succeeded", done.error);
  assert.equal(studio.store.state.packageStates[packageKey(plan.id, a.metadata.id)].state, "IntegrationQueued");
  assert.deepEqual(done.workspaceMembers?.map(m => [m.name, m.dir, m.access]), [["api", "api", "write"], ["web", "web", "write"]]);

  const evidence = studio.artifacts.getJson<any>(done.evidenceRef!);
  assert.equal(evidence.acceptanceValidation.passed, true, JSON.stringify(evidence.acceptanceValidation.checks));
  assert.ok(evidence.acceptanceValidation.checks.find((c: any) => c.name === "tests_pass")?.passed, "the combined check ran in both directories");
  assert.deepEqual(evidence.changedFiles.sort(), ["api/src/health.js", "web/src/status.js", "web/test/status.test.js"]);

  const mine = Object.values(studio.store.state.changeSets).filter(c => c.executionId === done.executionId);
  const whole = mine.find(c => !c.derivedFrom)!, parts = mine.filter(c => c.derivedFrom);
  assert.equal(done.changeSetId, whole.id, "the whole-workspace change stays the one the evidence vouches for");
  assert.deepEqual(parts.map(c => [c.repositoryId, c.memberDir, c.changedFiles.sort()]).sort(), [[api.id, "api", ["src/health.js"]], [web.id, "web", ["src/status.js", "test/status.test.js"]]].sort());
  assert.ok(parts.every(c => c.derivedFrom === whole.id && c.commit));
  assert.equal(execFileSync("git", ["-C", studio.store.state.repositories[api.id].path, "status", "--porcelain"]).toString(), "", "the user's repositories are untouched");
  assert.equal(Object.values(studio.store.state.repositories).filter(r => r.internal).length > 0, true, "the shared workspace is recorded as an internal repository");
});

test("a step cannot change a repository it only mounts for reading", { timeout: 180_000 }, async () => {
  const { studio, api, web } = await setup();
  const ini = await studio.createInitiative("Health", "Add health to api and show it in web", [api.id, web.id], "feature");
  const plan = await studio.planInitiative(ini.id);
  const [producer, consumer] = plan.packages;
  consumer.spec.dependencies = [{ package: producer.metadata.id, kind: "artifact", condition: "integrated" }];
  fixture(producer, [{ path: "src/health.js", content: "export const health = () => 'ok';\n" }]);
  producer.spec.scope = { writable: ["src/health.js"], protected: [] };
  // the consumer tries to edit the producer's code, which is only mounted
  fixture(consumer, [{ path: "api/src/health.js", content: "export const health = () => 'hacked';\n" }, { path: "web/src/status.js", content: "export const status = () => 'up';\n" }]);
  consumer.spec.scope = { writable: ["src/status.js"], protected: [] };
  consumer.spec.execution.maxAttempts = 1;
  studio.approvePlan(plan.id);
  await studio.engine.dispatch(plan.id, producer.metadata.id, { network: "approved-registry" });
  const state = (id: string) => studio.store.state.packageStates[packageKey(plan.id, id)]?.state;
  await waitFor(() => state(producer.metadata.id) === "IntegrationQueued", 120_000);
  const change = Object.values(studio.store.state.executions).find(e => e.planId === plan.id && e.workPackageId === producer.metadata.id)!.changeSetId!;
  await studio.integration.process(studio.integration.enqueue(ini.id, [change]).id);
  const ex = await studio.engine.dispatch(plan.id, consumer.metadata.id, { network: "approved-registry" });
  await waitFor(() => ["Failed", "Succeeded"].includes(studio.store.state.executions[ex.executionId].state), 120_000);
  const done = studio.store.state.executions[ex.executionId];
  assert.deepEqual(done.workspaceMembers?.map(m => [m.name, m.access]), [["web", "write"], ["api", "read"]], "the producer's integrated code was mounted read-only beside the consumer's repository");
  assert.equal(done.state, "Failed");
  const evidence = studio.artifacts.getJson<any>(done.evidenceRef!);
  assert.equal(evidence.scopeValidation.passed, false);
  assert.deepEqual(evidence.scopeValidation.checks.filter((c: any) => !c.passed).map((c: any) => c.name), ["api/src/health.js"], "only the read-only repository's file is flagged");
});

test("a consumer step can build and test against the producer's integrated code", { timeout: 180_000 }, async () => {
  const { studio, api, web } = await setup();
  const ini = await studio.createInitiative("Health", "Add health to api and show it in web", [api.id, web.id], "feature");
  const plan = await studio.planInitiative(ini.id);
  const [producer, consumer] = plan.packages;
  consumer.spec.dependencies = [{ package: producer.metadata.id, kind: "artifact", condition: "integrated" }];
  fixture(producer, [{ path: "src/health.js", content: "export const health = () => 'ok';\n" }]);
  producer.spec.scope = { writable: ["src/health.js"], protected: [] };
  // this check only passes if the producer's new file is really there, beside the consumer's repository
  consumer.spec.verifyCommand = `node --input-type=module -e "import('../api/src/health.js').then(m => process.exit(m.health() === 'ok' ? 0 : 1)).catch(() => process.exit(2))"`;
  fixture(consumer, [{ path: "web/src/status.js", content: "export const status = () => 'up';\n" }]);
  consumer.spec.scope = { writable: ["src/status.js"], protected: [] };
  studio.approvePlan(plan.id);
  const state = (id: string) => studio.store.state.packageStates[packageKey(plan.id, id)]?.state;
  await studio.engine.dispatch(plan.id, producer.metadata.id, { network: "approved-registry" });
  await waitFor(() => state(producer.metadata.id) === "IntegrationQueued", 120_000);
  const change = Object.values(studio.store.state.executions).find(e => e.planId === plan.id && e.workPackageId === producer.metadata.id)!.changeSetId!;
  await studio.integration.process(studio.integration.enqueue(ini.id, [change]).id);
  const ex = await studio.engine.dispatch(plan.id, consumer.metadata.id, { network: "approved-registry" });
  await waitFor(() => ["Failed", "Succeeded"].includes(studio.store.state.executions[ex.executionId].state), 120_000);
  const done = studio.store.state.executions[ex.executionId];
  assert.equal(done.state, "Succeeded", done.error);
  const evidence = studio.artifacts.getJson<any>(done.evidenceRef!);
  assert.ok(evidence.acceptanceValidation.checks.find((c: any) => c.name === "tests_pass")?.passed, "the consumer's own check imported the producer's code");
  assert.deepEqual(evidence.changedFiles, ["web/src/status.js"], "only the consumer's repository changed");
  const parts = Object.values(studio.store.state.changeSets).filter(c => c.executionId === done.executionId && c.derivedFrom);
  assert.deepEqual(parts.map(c => [c.repositoryId, c.changedFiles]), [[web.id, ["src/status.js"]]], "nothing is delivered for the read-only repository");
  assert.match(readFileSync(join(DATA, "composites", done.executionId, "api/src/health.js"), "utf8"), /ok/);
});
