import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { packageKey } from "../packages/persistence/store.ts";
import { detectScopeConflicts, layerPlan } from "../packages/dependency-scheduler/scheduler.ts";
import { ModelSupervisor } from "../packages/planning-engine/model-supervisor.ts";
import { validateProposal } from "../packages/planning-engine/plan-validation.ts";
import { exportNames, planningPrompt, type PlanProposer, type PlanProposerInput } from "../packages/planning-engine/plan-proposer.ts";
import { claudeAdapter } from "../adapters/harness-claude/index.ts";
import { summarizeInitiative } from "../packages/workflow-runtime/summary.ts";

const pkgJson = (name: string) => JSON.stringify({ name, type: "module", scripts: { test: "node --test" } });
let counter = 0;
function makeRepo(name: string, files: Record<string, string>) {
  const dir = join(DATA, `src-${++counter}`, name);
  for (const [file, content] of Object.entries({ "package.json": pkgJson(name), ...files })) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), content); }
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]);
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "init");
  return dir;
}
const noopTest = "import { test } from 'node:test'; test('placeholder', () => {});\n";

async function setup() {
  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const api = await studio.registerRepository(makeRepo("api", { "src/version.js": "export const v = 1;\n", "test/version.test.js": noopTest }), "api", {});
  const web = await studio.registerRepository(makeRepo("web", { "src/app.js": "export const app = 1;\n", "test/app.test.js": noopTest }), "web", {});
  await studio.inspectRepository(api.id); await studio.inspectRepository(web.id);
  return { studio, api, web };
}

// ───────── validation ─────────

const REPOS = [
  { id: "R-API", name: "api", paths: ["src/version.js", "test/version.test.js", "package.json"] },
  { id: "R-WEB", name: "web", paths: ["src/app.js", "test/app.test.js", "package.json"] },
];
const item = (id: string, repository: unknown, writable: string[], extra: object = {}) =>
  ({ id, repository, title: `Title ${id}`, objective: `Objective ${id}`, writable, dependsOn: [], ...extra });
const proposal = (...packages: object[]) => ({ rationale: "split by repository", packages });

test("a multi-repository proposal assigns each package to a repository and checks scope against that repository only", () => {
  const ok = validateProposal(proposal(item("WP-01", "api", ["src/health.js"]), item("WP-02", "web", ["src/status.js"], { dependsOn: ["WP-01"] })), { repositories: REPOS });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(ok.proposal.packages.map(p => p.repositoryId), ["R-API", "R-WEB"], "names resolve to ids; cross-repository dependsOn is allowed");
  const byId = validateProposal(proposal(item("WP-01", "R-API", ["src/health.js"]), item("WP-02", "R-WEB", ["src/status.js"])), { repositories: REPOS });
  assert.equal(byId.ok, true, "an id works as well as a name");
  const deep = validateProposal(proposal(item("WP-01", "api", ["services/billing/deep/new/file.js"]), item("WP-02", "web", ["src/status.js"])), { repositories: REPOS });
  assert.equal(deep.ok, false);
});

test("a multi-repository proposal is rejected when it names no repository, an unknown one, or leaves one out", () => {
  const reason = (raw: unknown) => { const r = validateProposal(raw, { repositories: REPOS }); assert.equal(r.ok, false); return r.ok ? "" : r.reason; };
  assert.match(reason(proposal(item("WP-01", undefined, ["src/a.js"]), item("WP-02", "web", ["src/b.js"]))), /does not say which repository/);
  assert.match(reason(proposal(item("WP-01", "billing", ["src/a.js"]), item("WP-02", "web", ["src/b.js"]))), /unknown repository/);
  assert.match(reason(proposal(item("WP-01", "api", ["src/a.js"]), item("WP-02", "api", ["src/b.js"]))), /no package covers the selected repository web/);
  assert.match(reason(proposal(item("WP-01", "api", ["src/a.js"], { dependsOn: ["WP-02"] }), item("WP-02", "web", ["src/b.js"], { dependsOn: ["WP-01"] }))), /cycle/, "cross-repository cycles are still cycles");
  const twin = [{ ...REPOS[0], id: "A" }, { ...REPOS[0], id: "B" }];
  const ambiguous = validateProposal(proposal(item("WP-01", "api", ["src/a.js"]), item("WP-02", "B", ["src/b.js"])), { repositories: twin });
  assert.equal(ambiguous.ok, false, "two repositories with the same name cannot be told apart by name");
});

test("a one-repository proposal behaves exactly as before", () => {
  assert.equal(validateProposal(proposal(item("WP-01", undefined, ["src/a.js"])), { paths: REPOS[0].paths }).ok, true);
  assert.equal(validateProposal(proposal(item("WP-01", undefined, ["src/a.js"])), { repositories: [REPOS[0]] }).ok, true);
});

test("the prompt tells the model to name the repository and to describe interfaces across repositories", () => {
  const many = planningPrompt({ initiative: { title: "Health", objective: "Add health" } as any, workflow: "feature", maxPackages: 8,
    repositories: [{ name: "api", directory: "api", paths: ["src/v.js"], verifyCommand: "npm test" }, { name: "web app", directory: "web_app", paths: ["src/a.js"] }] });
  assert.match(many, /Repository "api" \(directory api\//);
  assert.match(many, /Repository "web app" \(directory web_app\//);
  assert.match(many, /"repository":"<repository name>"/);
  assert.match(many, /depend on the producer package/);
  const one = planningPrompt({ initiative: { title: "Health", objective: "Add health" } as any, workflow: "feature", maxPackages: 8, paths: ["src/v.js"], verifyCommand: "npm test" });
  assert.doesNotMatch(one, /"repository"/, "a single-repository prompt is unchanged");
  assert.deepEqual(exportNames(["api", "api", "../evil", ".hidden", "a b"]), ["api", "api-2", "__evil", "_hidden", "a_b"]);
});

// ───────── supervisor ─────────

class FakeProposer implements PlanProposer {
  calls: PlanProposerInput[] = [];
  constructor(private raw: unknown) {}
  async propose(input: PlanProposerInput) { this.calls.push(input); return { raw: this.raw, via: "fake" }; }
}

test("the model supervisor plans across two repositories with a cross-repository dependency", async () => {
  const { studio, api, web } = await setup();
  const initiative = { ...(await studio.createInitiative("Health", "Add a health helper to api and show it in web", [api.id, web.id], "feature")), decompose: true };
  const repos = [];
  for (const repo of [api, web]) repos.push({ repo, profile: studio.store.state.profiles[repo.id], snapshot: await studio.snapshotRepository(repo.id) });
  const input = { initiative, repos, availability: await studio.harnessAvailability() };
  const proposer = new FakeProposer(proposal(
    item("WP-01", "api", ["src/health.js", "test/health.test.js"], { title: "Health helper in api" }),
    item("WP-02", "api", ["src/version.js"], { title: "Bump version" }),
    item("WP-03", "web", ["src/status.js", "test/status.test.js"], { title: "Status panel in web", dependsOn: ["WP-01"] })));
  const planned = await new ModelSupervisor(studio.supervisor, proposer).plan(input);
  assert.equal(proposer.calls.length, 1);
  assert.equal(proposer.calls[0].repositories.length, 2);
  assert.match(proposer.calls[0].prompt, /Repository "api"/);
  assert.deepEqual(planned.packages.map(w => w.spec.repositories[0].id), [api.id, api.id, web.id]);
  assert.deepEqual(planned.packages[2].spec.dependencies, [{ package: "WP-01", kind: "artifact", condition: "integrated" }]);
  assert.deepEqual(layerPlan(planned.packages), [["WP-01", "WP-02"], ["WP-03"]]);
  assert.equal(planned.packages[2].spec.verifyCommand, "npm test", "each package keeps its own repository's verification");
  assert.ok(planned.solutionDesign.decisions.some(d => /across 2 repositories/.test(d)));
  assert.ok(planned.solutionDesign.decisions.some(d => /WP-03 waits for work in another repository/.test(d)));
  assert.ok(!planned.solutionDesign.decisions.some(d => d.startsWith("Could not break")));
});

test("a proposal that skips a repository falls back to the standard per-repository plan, with a note", async () => {
  const { studio, api, web } = await setup();
  const initiative = { ...(await studio.createInitiative("Health", "Add a health helper", [api.id, web.id], "feature")), decompose: true };
  const repos = [];
  for (const repo of [api, web]) repos.push({ repo, profile: studio.store.state.profiles[repo.id], snapshot: await studio.snapshotRepository(repo.id) });
  const input = { initiative, repos, availability: await studio.harnessAvailability() };
  const planned = await new ModelSupervisor(studio.supervisor, new FakeProposer(proposal(item("WP-01", "api", ["src/health.js"])))).plan(input);
  assert.equal(planned.packages.length, 2, "one standard package per repository");
  assert.ok(planned.solutionDesign.decisions.some(d => /Could not break this into steps: .*no package covers the selected repository web.* Kept the standard plan\./.test(d)));
});

// ───────── running it ─────────

test("two repositories: independent steps run in parallel and each repository gets its own delivery", { timeout: 180_000 }, async () => {
  const { studio, api, web } = await setup();
  const ini = await studio.createInitiative("Add status", "Add health to api and status to web", [api.id, web.id], "feature");
  const plan = await studio.planInitiative(ini.id);
  assert.equal(plan.packages.length, 2);
  const [a, b] = plan.packages;
  const edit = (w: typeof a, path: string, content: string) => {
    w.spec.execution.preferredHarness = "fixture"; w.spec.execution.fallbackHarnesses = ["fixture"];
    w.spec.execution.fixture = { edits: [{ path, content }] }; w.spec.scope = { writable: [path], protected: [] };
  };
  edit(a, "src/health.js", "export const health = () => 'ok';\n"); edit(b, "src/status.js", "export const status = () => 'up';\n");
  studio.approvePlan(plan.id);
  const state = (id: string) => studio.store.state.packageStates[packageKey(plan.id, id)]?.state;
  const deps = () => ({ state: studio.store.state, readiness: (id: string) => studio.engine.readiness(id), interactions: (id: string) => studio.engine.pendingInteractions(id) });
  assert.equal(summarizeInitiative(studio.store.state.initiatives[ini.id], deps()).nextAction?.endpoint, `/api/plans/${plan.id}/dispatch-ready`);
  for (const r of studio.engine.readiness(plan.id).filter(x => x.ready)) await studio.engine.dispatch(plan.id, r.packageId, { network: "approved-registry" });
  await waitFor(() => plan.packages.every(w => state(w.metadata.id) === "IntegrationQueued"), 120_000);
  const review = summarizeInitiative(studio.store.state.initiatives[ini.id], deps());
  assert.equal(review.stage, "review");

  const changeSets = new Map<string, string[]>();
  for (const e of Object.values(studio.store.state.executions).filter(x => x.planId === plan.id && x.state === "Succeeded")) {
    const repo = plan.packages.find(w => w.metadata.id === e.workPackageId)!.spec.repositories[0].id;
    changeSets.set(repo, [...changeSets.get(repo) ?? [], e.changeSetId!]);
  }
  assert.equal(changeSets.size, 2);
  const batches = [...changeSets.values()].map(ids => studio.integration.enqueue(ini.id, ids));
  for (const batch of batches) await studio.integration.process(batch.id);
  assert.deepEqual(batches.map(x => studio.store.state.batches[x.id].state), ["published", "published"]);
  assert.deepEqual(new Set(batches.map(x => studio.store.state.batches[x.id].repositoryId)), new Set([api.id, web.id]));
  assert.equal(Object.values(studio.store.state.deliveries).filter(d => d.outcome === "created").length, 2, "one delivery per repository");
  assert.equal(summarizeInitiative(studio.store.state.initiatives[ini.id], deps()).stage, "done");
  for (const [name, file] of [["api", "src/health.js"], ["web", "src/status.js"]]) {
    const repo = studio.store.state.repositories[(name === "api" ? api : web).id];
    assert.match(execFileSync("git", ["-C", repo.path, "ls-tree", "-r", "--name-only", `devstudio/delivery/${ini.id.toLowerCase()}`]).toString(), new RegExp(file.replace(".", "\\.")));
  }
});

test("a step in one repository waits for a step in another and is told what changed there", { timeout: 180_000 }, async () => {
  const { studio, api, web } = await setup();
  const ini = await studio.createInitiative("Add status", "Add health to api and use it in web", [api.id, web.id], "feature");
  const plan = await studio.planInitiative(ini.id);
  const [producer, consumer] = plan.packages;
  consumer.spec.dependencies = [{ package: producer.metadata.id, kind: "artifact", condition: "integrated" }];
  const edit = (w: typeof producer, path: string, content: string) => {
    w.spec.execution.preferredHarness = "fixture"; w.spec.execution.fallbackHarnesses = ["fixture"];
    w.spec.execution.fixture = { edits: [{ path, content }] }; w.spec.scope = { writable: [path], protected: [] };
  };
  edit(producer, "src/health.js", "export const health = () => 'ok';\n"); edit(consumer, "src/status.js", "export const status = () => 'up';\n");
  // the consumer runs beside the producer's integrated code, with its own repository in a directory of the shared workspace
  consumer.spec.execution.fixture = { edits: [{ path: "web/src/status.js", content: "export const status = () => 'up';\n" }] };
  studio.approvePlan(plan.id);
  const state = (id: string) => studio.store.state.packageStates[packageKey(plan.id, id)]?.state;
  const ready = () => studio.engine.readiness(plan.id).filter(r => r.ready).map(r => r.packageId);
  assert.deepEqual(ready(), [producer.metadata.id], "the consumer is not startable while the producer is unfinished");
  await assert.rejects(studio.engine.dispatch(plan.id, consumer.metadata.id), /must be integrated/);
  await studio.engine.dispatch(plan.id, producer.metadata.id, { network: "approved-registry" });
  await waitFor(() => state(producer.metadata.id) === "IntegrationQueued", 120_000);
  assert.deepEqual(ready(), [], "finished but not yet integrated is still not enough");

  const change = Object.values(studio.store.state.executions).find(e => e.planId === plan.id && e.workPackageId === producer.metadata.id && e.state === "Succeeded")!.changeSetId!;
  const batch = studio.integration.enqueue(ini.id, [change]);
  await studio.integration.process(batch.id);
  assert.deepEqual(ready(), [consumer.metadata.id], "integrating the producer releases the consumer");

  const ex = await studio.engine.dispatch(plan.id, consumer.metadata.id, { network: "approved-registry" });
  await waitFor(() => state(consumer.metadata.id) === "IntegrationQueued", 120_000);
  const input = studio.store.state.executions[ex.executionId].dependencyInputs?.[0];
  assert.equal(input?.package, producer.metadata.id);
  assert.equal(input?.upstream?.repository, "api", "the consumer is told which repository the change is in");
  assert.deepEqual(input?.upstream?.changedFiles, ["src/health.js"]);

  const lc = await claudeAdapter().prepare(
    { workPackage: consumer, codingStandards: [], acceptanceCriteria: ["tests_pass"], dependencyInputs: studio.store.state.executions[ex.executionId].dependencyInputs } as any,
    { runtime: "native", workspacePath: "/w", env: {} } as any);
  assert.match(lc.args[1], /in repository api: feature · api; changed src\/health\.js/);
  assert.match(lc.args[1], /NOT in your checkout/);
});

// ───────── one step over several repositories ─────────

test("a proposal may make one step over two repositories, with globs under each repository's directory", () => {
  const ok = validateProposal(proposal(
    item("WP-01", undefined, ["api/src/health.js", "web/src/status.js", "web/test/status.test.js"], { repositories: ["api", "web"], repository: undefined })),
    { repositories: REPOS });
  assert.equal(ok.ok, true, ok.ok ? "" : ok.reason);
  if (ok.ok) assert.deepEqual([ok.proposal.packages[0].repositoryId, ok.proposal.packages[0].repositoryIds], ["R-API", ["R-API", "R-WEB"]]);
  const reason = (raw: unknown) => { const r = validateProposal(raw, { repositories: REPOS }); assert.equal(r.ok, false); return r.ok ? "" : r.reason; };
  const both = (writable: string[], extra: object = {}) => proposal(item("WP-01", undefined, writable, { repositories: ["api", "web"], repository: undefined, ...extra }));
  assert.match(reason(both(["src/health.js", "src/status.js"])), /must start with one of the listed repository directories \(api, web\)/, "unprefixed globs are ambiguous");
  assert.match(reason(both(["api/src/health.js"])), /lists repository web but has no writable scope in it/);
  assert.match(reason(both(["api/src/health.js", "billing/src/x.js"])), /must start with one of the listed repository directories/);
  assert.match(reason(both(["api/a/b/c/d/e.js", "web/src/status.js"])), /matches nothing in api/);
  assert.match(reason(both(["api/src/health.js", "web/src/s.js"], { repository: "api" })), /both "repository" and "repositories"/);
  assert.match(reason(proposal(item("WP-01", undefined, ["api/src/a.js", "api/src/b.js"], { repositories: ["api", "api"], repository: undefined }))), /lists repository api twice/);
  // the other repository still has to be covered by something
  assert.match(reason(proposal(item("WP-01", undefined, ["src/a.js"], { repositories: ["api"], repository: undefined }))), /no package covers the selected repository web/, "a list of one repository is an ordinary step");
});

test("the model supervisor builds a step over two repositories with a combined check and per-repository baselines", async () => {
  const { studio, api, web } = await setup();
  const initiative = { ...(await studio.createInitiative("Health", "Add a health helper to api and show it in web", [api.id, web.id], "feature")), decompose: true };
  const repos = [];
  for (const repo of [api, web]) repos.push({ repo, profile: studio.store.state.profiles[repo.id], snapshot: await studio.snapshotRepository(repo.id) });
  const input = { initiative, repos, availability: await studio.harnessAvailability() };
  const proposer = new FakeProposer(proposal(
    item("WP-01", undefined, ["api/src/health.js", "web/src/status.js"], { repositories: ["api", "web"], repository: undefined, title: "Health end to end" }),
    item("WP-02", "web", ["src/docs.js"], { title: "Docs", dependsOn: ["WP-01"] })));
  const planned = await new ModelSupervisor(studio.supervisor, proposer).plan(input);
  const [together, alone] = planned.packages;
  assert.deepEqual(together.spec.repositories.map(r => [r.id, r.dir, r.verifyCommand]), [[api.id, "api", "npm test"], [web.id, "web", "npm test"]]);
  assert.deepEqual(together.spec.repositories.map(r => r.baseline), repos.map(r => r.snapshot.commitSha), "each repository keeps its own pinned baseline");
  assert.equal(together.spec.verifyCommand, "(cd 'api' && npm test) && (cd 'web' && npm test)");
  assert.deepEqual(together.spec.scope.writable, ["api/src/health.js", "web/src/status.js"]);
  assert.deepEqual(alone.spec.scope.writable, ["src/docs.js"], "a one-repository step keeps repository-relative globs");
  assert.equal(alone.spec.repositories.length, 1);
  assert.ok(planned.solutionDesign.decisions.some(d => /WP-01 changes 2 repositories together, in one shared workspace/.test(d)));
  assert.ok(together.spec.acceptance.includes("tests_pass"));
});

test("scope conflicts are found per repository, including between a shared step and an ordinary one", () => {
  const step = (id: string, repositories: any[], writable: string[], protectedGlobs: string[] = []): any =>
    ({ metadata: { id }, spec: { repositories, scope: { writable, protected: protectedGlobs }, dependencies: [] } });
  const shared = step("WP-01", [{ id: "A", dir: "api" }, { id: "W", dir: "web" }], ["api/src/**", "web/src/**"]);
  assert.equal(detectScopeConflicts([shared, step("WP-02", [{ id: "A" }], ["src/health.js"])]).length, 1, "api/src/** overlaps api's own src/health.js");
  assert.equal(detectScopeConflicts([shared, step("WP-03", [{ id: "A" }], ["docs/**"])]).length, 0);
  assert.equal(detectScopeConflicts([shared, step("WP-04", [{ id: "Z" }], ["src/**"])]).length, 0, "another repository entirely");
  assert.equal(detectScopeConflicts([step("WP-05", [{ id: "A" }], ["src/**"]), step("WP-06", [{ id: "W" }], ["src/**"])]).length, 0, "same path, different repositories");
});
