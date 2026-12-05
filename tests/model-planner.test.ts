import { DATA } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { finalizePlan } from "../packages/planning-engine/supervisor.ts";
import { ModelSupervisor } from "../packages/planning-engine/model-supervisor.ts";
import type { PlanProposer, PlanProposerInput } from "../packages/planning-engine/plan-proposer.ts";
import { MAX_PACKAGES, globFitsSnapshot, parseProposalText, validateProposal } from "../packages/planning-engine/plan-validation.ts";
import { evaluateReadiness, layerPlan } from "../packages/dependency-scheduler/scheduler.ts";
import type { Initiative, WorkPackageState } from "../packages/contracts/index.ts";

const PATHS = ["package.json", "README.md", "AGENTS.md", "src/greeting.js", "src/util/strings.js", "test/greeting.test.js"];
const pkg = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `Title ${id}`, objective: `Do ${id}`, writable: [`src/${id.toLowerCase()}.js`, `test/${id.toLowerCase()}.test.js`], dependsOn: [], ...extra,
});
const plan = (...packages: unknown[]) => ({ rationale: "split by concern", packages });
const reject = (raw: unknown, pattern: RegExp) => {
  const checked = validateProposal(raw, { paths: PATHS });
  assert.equal(checked.ok, false, "expected rejection");
  if (!checked.ok) assert.match(checked.reason, pattern);
};

test("validator accepts a well-formed proposal and normalises it", () => {
  const checked = validateProposal(plan(
    pkg("WP-01", { writable: ["./src/retry.js", "test/retry.test.js"], acceptance: ["tests_pass", "new_tests_pass"] }),
    pkg("WP-02", { dependsOn: ["WP-01", "WP-01"], protected: ["package.json"] })), { paths: PATHS });
  assert.ok(checked.ok, checked.ok ? "" : checked.reason);
  if (!checked.ok) return;
  assert.equal(checked.proposal.rationale, "split by concern");
  assert.deepEqual(checked.proposal.packages[0].writable, ["src/retry.js", "test/retry.test.js"]);
  assert.deepEqual(checked.proposal.packages[0].acceptance, ["tests_pass"], "aliases normalise and duplicates collapse");
  assert.deepEqual(checked.proposal.packages[1].dependsOn, ["WP-01"]);
  assert.deepEqual(checked.proposal.packages[1].protected, ["package.json"]);
});

test("validator accepts one package and exactly the maximum", () => {
  assert.ok(validateProposal(plan(pkg("WP-01")), { paths: PATHS }).ok);
  const many = Array.from({ length: MAX_PACKAGES }, (_, i) => pkg(`WP-0${i + 1}`));
  assert.ok(validateProposal(plan(...many), { paths: PATHS }).ok);
});

test("validator rejection matrix", () => {
  reject(null, /not a JSON object/);
  reject([], /not a JSON object/);
  reject({}, /no packages/);
  reject({ packages: [] }, /no packages/);
  reject({ packages: "WP-01" }, /no packages/);
  reject(plan(...Array.from({ length: MAX_PACKAGES + 1 }, (_, i) => pkg(`WP-0${i + 1}`))), /limit is 8/);
  reject(plan(pkg("WP-01"), pkg("WP-01", { writable: ["src/other.js"] })), /duplicate package id WP-01/);
  reject(plan(pkg("task-1")), /invalid id/);
  reject(plan(pkg("WP-01", { objective: "   " })), /no objective/);
  reject(plan(pkg("WP-01", { title: "" })), /no title/);
  reject(plan(pkg("WP-01", { dependsOn: ["WP-09"] })), /unknown package WP-09/);
  reject(plan(pkg("WP-01", { dependsOn: ["WP-01"] })), /depends on itself/);
  reject(plan(pkg("WP-01", { dependsOn: ["WP-02"] }), pkg("WP-02", { dependsOn: ["WP-01"] })), /cycle/);
  reject(plan(pkg("WP-01", { dependsOn: ["WP-03"] }), pkg("WP-02", { dependsOn: ["WP-01"] }), pkg("WP-03", { dependsOn: ["WP-02"] })), /cycle/);
  reject(plan(pkg("WP-01", { dependsOn: "WP-02" })), /dependsOn must be an array/);
  reject(plan(pkg("WP-01", { writable: ["../outside/**"] })), /"\.\."/);
  reject(plan(pkg("WP-01", { writable: ["src/../../etc/passwd"] })), /"\.\."/);
  reject(plan(pkg("WP-01", { writable: ["/etc/**"] })), /not relative/);
  reject(plan(pkg("WP-01", { writable: ["C:/Windows/**"] })), /not relative/);
  reject(plan(pkg("WP-01", { writable: [] })), /empty writable scope/);
  reject(plan(pkg("WP-01", { writable: [""] })), /empty/);
  reject(plan(pkg("WP-01", { writable: undefined })), /array of globs/);
  reject(plan(pkg("WP-01", { writable: [".git/**"] })), /platform-owned/);
  reject(plan(pkg("WP-01", { writable: [".devstudio/x"] })), /platform-owned/);
  reject(plan(pkg("WP-01", { writable: ["nowhere/deep/in/space/file.js"] })), /matches nothing/);
  reject(plan(pkg("WP-01", { writable: ["**/missing.js"] })), /matches nothing/);
  reject(plan(pkg("WP-01", { acceptance: ["tests_pass", "ships_to_production"] })), /unknown acceptance criterion/);
  reject(plan(pkg("WP-01", { acceptance: "tests_pass" })), /unknown acceptance criterion/);
  reject("nope", /not a JSON object/);
  reject(plan("nope"), /not an object/);
  reject(plan(null), /not an object/);
});

test("scope globs: existing paths and clearly new paths pass, invented deep paths do not", () => {
  const fits = (glob: string) => globFitsSnapshot(glob, PATHS);
  assert.ok(fits("src/**"));
  assert.ok(fits("src/greeting.js"));
  assert.ok(fits("test/*.test.js"));
  assert.ok(fits("src/retry.js"), "new file in an existing directory");
  assert.ok(fits("src/cli/index.js"), "new directory and file under an existing directory");
  assert.ok(fits("src/cli/**"));
  assert.ok(fits("cli/main.js"), "new top-level directory");
  assert.ok(fits("tests/**"), "new top-level directory glob");
  assert.ok(!fits("src/a/b/c/d.js"));
  assert.ok(!fits("lib/a/b/c.js"));
  assert.ok(!fits("*.nothing"));
});

test("proposal text is extracted from bare, fenced and chatty replies", () => {
  const json = JSON.stringify(plan(pkg("WP-01")));
  assert.deepEqual(parseProposalText(json), JSON.parse(json));
  assert.deepEqual(parseProposalText("```json\n" + json + "\n```"), JSON.parse(json));
  assert.deepEqual(parseProposalText("Here is the plan:\n" + json + "\nHope that helps."), JSON.parse(json));
  assert.throws(() => parseProposalText("I could not do that."), /valid JSON/);
  assert.throws(() => parseProposalText("{ not json }"), /valid JSON/);
});

// ───────── supervisor behaviour over the real heuristic planner and a real snapshot ─────────

class FakeProposer implements PlanProposer {
  calls: PlanProposerInput[] = [];
  constructor(private respond: (input: PlanProposerInput) => Promise<{ raw: unknown; via: string }> | { raw: unknown; via: string }) {}
  async propose(input: PlanProposerInput) { this.calls.push(input); return this.respond(input); }
}
const fake = (raw: unknown) => new FakeProposer(() => ({ raw, via: "fake" }));

async function setup() {
  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const repo = (await studio.bootstrapFixtures(["node-service"]))[0];
  const profile = await studio.inspectRepository(repo.id);
  const snapshot = await studio.snapshotRepository(repo.id);
  const make = async (over: Partial<Initiative> & { workflow: Initiative["workflow"] }): Promise<Initiative> =>
    ({ ...(await studio.createInitiative("Utilities", "Add a retry helper, a rate limiter and logging", [repo.id], over.workflow, over.checks)), ...over });
  const input = async (initiative: Initiative) => ({ initiative, repos: [{ repo, profile: snapshot.profile ?? profile, snapshot }], availability: await studio.harnessAvailability() });
  return { studio, repo, make, input };
}

const FOUND_ONE = /^Could not break this into steps: .+\. Planned as a single package\.$/;

test("fallback for every failure mode keeps the single-package plan and says why", async () => {
  const { studio, make, input } = await setup();
  const initiative = await make({ workflow: "feature", decompose: true });
  const heuristic = await studio.supervisor.plan(await input(initiative));
  assert.equal(heuristic.packages.length, 1);
  const cases: [string, PlanProposer, RegExp, number?][] = [
    ["no harness", new FakeProposer(() => { throw new Error("no coding harness (Pi, Claude or Codex) is installed and signed in"); }), /no coding harness/],
    ["model error", new FakeProposer(() => { throw new Error("claude exited 1: overloaded"); }), /claude exited 1/],
    ["invalid JSON", fake("Sure! I would split this into three parts."), /valid JSON/],
    ["not an object", fake(JSON.stringify([1, 2, 3])), /not a JSON object/],
    ["validation failure", fake(JSON.stringify(plan(pkg("WP-01", { writable: ["../escape"] })))), /plan was rejected: .*"\.\."/],
    ["dependency cycle", fake(JSON.stringify(plan(pkg("WP-01", { dependsOn: ["WP-02"] }), pkg("WP-02", { dependsOn: ["WP-01"] })))), /cycle/],
    ["timeout", new FakeProposer(() => new Promise(() => {})), /did not answer within/, 30],
  ];
  for (const [name, proposer, reason, timeoutMs] of cases) {
    const planned = await new ModelSupervisor(studio.supervisor, proposer, { timeoutMs }).plan(await input(initiative));
    assert.equal(planned.packages.length, 1, name);
    assert.equal(planned.planner, heuristic.planner, `${name}: planner label stays honest`);
    assert.equal(planned.packages[0].spec.scope.writable[0], "**", name);
    const note = planned.solutionDesign.decisions.find(d => d.startsWith("Could not break this into steps"));
    assert.ok(note, `${name}: decision note present`);
    assert.match(note, FOUND_ONE, name);
    assert.match(note, reason, name);
    assert.deepEqual(planned.solutionDesign.decisions.slice(0, -1), heuristic.solutionDesign.decisions, `${name}: nothing else changed`);
  }
});

test("a three-package proposal with a dependency makes two layers and correct readiness", async () => {
  const { studio, make, input } = await setup();
  const initiative = await make({ workflow: "feature", decompose: true });
  const proposer = fake(JSON.stringify(plan(
    pkg("WP-01", { title: "Retry helper", writable: ["src/retry.js", "test/retry.test.js"] }),
    pkg("WP-02", { title: "Logging helpers", writable: ["src/logging.js", "test/logging.test.js"], acceptance: ["tests_added"] }),
    pkg("WP-03", { title: "CLI entry point", writable: ["src/cli.js", "test/cli.test.js"], dependsOn: ["WP-01"] }))));
  const planned = await new ModelSupervisor(studio.supervisor, proposer).plan(await input(initiative));
  assert.equal(proposer.calls.length, 1);
  assert.ok(proposer.calls[0].checkoutPath && proposer.calls[0].paths.includes("src/greeting.js"), "proposer sees the snapshot checkout and file list");
  assert.equal(planned.planner, "model-supervisor via fake");
  assert.equal(planned.packages.length, 3);
  assert.deepEqual(planned.packages.map(w => w.metadata.id), ["WP-01", "WP-02", "WP-03"]);
  assert.deepEqual(planned.packages[2].spec.dependencies, [{ package: "WP-01", kind: "artifact", condition: "integrated" }]);
  assert.deepEqual(layerPlan(planned.packages), [["WP-01", "WP-02"], ["WP-03"]]);
  assert.ok(planned.solutionDesign.decisions.some(d => /Split into 3 work packages in 2 layers/.test(d)));
  assert.ok(planned.solutionDesign.decisions.some(d => d.includes("split by concern")), "rationale recorded");
  assert.ok(!planned.solutionDesign.decisions.some(d => d.startsWith("Could not break")));
  for (const w of planned.packages) {
    assert.equal(w.spec.workflow, "feature");
    assert.equal(w.spec.verifyCommand, "npm test");
    assert.deepEqual(w.spec.repositories, planned.packages[0].spec.repositories);
    for (const required of ["no_scope_violations", "tests_pass", "no_secrets_added"]) assert.ok(w.spec.acceptance.includes(required), `${w.metadata.id} keeps ${required}`);
    assert.match(w.spec.objective, /Add a retry helper, a rate limiter and logging/, "overall request stays visible");
  }

  const finalized = { ...finalizePlan(planned), approved: true };
  assert.deepEqual(finalized.conflicts, []);
  const ready = (states: Record<string, WorkPackageState>) => Object.fromEntries(evaluateReadiness(finalized, states).map(r => [r.packageId, r]));
  const start = ready({});
  assert.ok(start["WP-01"].ready && start["WP-02"].ready, "independent packages start together");
  assert.ok(!start["WP-03"].ready);
  assert.deepEqual(start["WP-03"].blockedBy, ["WP-01"]);
  assert.ok(ready({ "WP-01": "Integrated" })["WP-03"].ready, "dependent package unblocks once its predecessor is integrated");
  assert.ok(!ready({ "WP-01": "IntegrationQueued" })["WP-03"].ready, "queued is not integrated");
});

test("overlapping scopes are kept and serialised, not rejected", async () => {
  const { studio, make, input } = await setup();
  const initiative = await make({ workflow: "fix", decompose: true, checks: { probe: "node --test test/*.test.js", expectedFailure: "fail" } });
  const planned = await new ModelSupervisor(studio.supervisor, fake(JSON.stringify(plan(
    pkg("WP-01", { writable: ["src/**"] }), pkg("WP-02", { writable: ["src/util/**"] }))))).plan(await input(initiative));
  assert.equal(planned.packages.length, 2);
  assert.equal(planned.planner, "model-supervisor via fake");
  assert.ok(planned.solutionDesign.decisions.some(d => /overlapping paths.*one at a time/.test(d)));
  const finalized = { ...finalizePlan(planned), approved: true };
  assert.equal(finalized.conflicts.length, 1);
  assert.equal(finalized.conflicts[0].kind, "path");
  const running = evaluateReadiness(finalized, { "WP-01": "Running" }).find(r => r.packageId === "WP-02")!;
  assert.equal(running.ready, false);
  assert.deepEqual(running.blockedBy, ["WP-01"]);
  assert.match(running.reasons.join(), /exclusive scope lock/);
  assert.ok(evaluateReadiness(finalized, {}).every(r => r.ready), "nothing active, both may start; the lock applies once one runs");
});

test("model acceptance can add criteria but never remove the required ones", async () => {
  const { studio, make, input } = await setup();
  const initiative = await make({ workflow: "feature", decompose: true });
  const planned = await new ModelSupervisor(studio.supervisor, fake(JSON.stringify(plan(
    pkg("WP-01", { acceptance: ["contracts_untouched"], protected: ["package.json"] })))), {}).plan(await input(initiative));
  assert.equal(planned.packages.length, 1);
  assert.equal(planned.planner, "model-supervisor via fake");
  const spec = planned.packages[0].spec;
  assert.ok(["no_scope_violations", "tests_pass", "no_secrets_added", "contracts_untouched"].every(name => spec.acceptance.includes(name)));
  assert.deepEqual(spec.scope.protected, ["package.json"]);
});

test("decompose false or unset never calls the proposer", async () => {
  const { studio, make, input } = await setup();
  for (const decompose of [undefined, false]) {
    const proposer = new FakeProposer(() => { throw new Error("must not be called"); });
    const initiative = await make({ workflow: "feature", decompose });
    const planned = await new ModelSupervisor(studio.supervisor, proposer).plan(await input(initiative));
    assert.equal(proposer.calls.length, 0);
    assert.equal(planned.packages.length, 1);
    assert.equal(planned.planner, studio.supervisor.name);
    assert.ok(!planned.solutionDesign.decisions.some(d => d.startsWith("Could not break")), "no note when the user did not ask");
  }
});

test("review, audit and demo never decompose", async () => {
  const { studio, make, input } = await setup();
  const valid = JSON.stringify(plan(pkg("WP-01"), pkg("WP-02")));
  const cases: [Initiative["workflow"], Initiative["checks"]?][] = [["review"], ["audit", { controls: ["CTRL-1"] }], ["demo"]];
  for (const [workflow, checks] of cases) {
    const proposer = fake(valid);
    const initiative = await make({ workflow, checks, decompose: true });
    const direct = await studio.supervisor.plan(await input(initiative));
    const planned = await new ModelSupervisor(studio.supervisor, proposer).plan(await input(initiative));
    assert.equal(proposer.calls.length, 0, `${workflow}: proposer not invoked`);
    assert.deepEqual(planned.packages, direct.packages, `${workflow}: packages unchanged`);
    assert.equal(planned.planner, direct.planner);
    assert.ok(planned.solutionDesign.decisions.some(d => d.startsWith("Could not break this into steps")), `${workflow}: says why`);
  }
});

test("other limits fall back before asking the model", async () => {
  const { studio, repo, make, input } = await setup();
  const proposer = fake(JSON.stringify(plan(pkg("WP-01"), pkg("WP-02"))));
  const supervisor = new ModelSupervisor(studio.supervisor, proposer);
  const folder = await make({ workflow: "feature", decompose: true, sources: { [repo.id]: { folder: "src" } } });
  const planned = await supervisor.plan(await input(folder));
  assert.equal(proposer.calls.length, 0);
  assert.match(planned.solutionDesign.decisions.at(-1)!, /source folder/);
  const bare = await input(await make({ workflow: "feature", decompose: true }));
  const noSource = await supervisor.plan({ ...bare, repos: [{ ...bare.repos[0], snapshot: { ...bare.repos[0].snapshot, sourcePath: undefined } }] });
  assert.equal(proposer.calls.length, 0);
  assert.match(noSource.solutionDesign.decisions.at(-1)!, /no source checkout/);
});

test("platform: decompose is stored, validated, and planning falls back without a model", async () => {
  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const repo = (await studio.bootstrapFixtures(["node-service"]))[0];
  assert.equal((await studio.createInitiative("Plain", "Do a thing", [repo.id], "feature")).decompose, undefined);
  await assert.rejects(() => studio.createInitiative("Bad", "Do a thing", [repo.id], "feature", undefined, undefined, undefined, undefined, "yes" as unknown as boolean), /decompose must be true or false/);
  const previous = process.env.DEVSTUDIO_PLANNER_HARNESS;
  process.env.DEVSTUDIO_PLANNER_HARNESS = "off"; // never reach a real model from the test suite
  try {
    const initiative = await studio.createInitiative("Split", "Add a retry helper and a CLI", [repo.id], "feature", undefined, undefined, undefined, undefined, true);
    assert.equal(initiative.decompose, true);
    const planned = await studio.planInitiative(initiative.id);
    assert.equal(planned.packages.length, 1);
    assert.equal(planned.planner, studio.supervisor.name);
    assert.match(planned.solutionDesign.decisions.at(-1)!, /^Could not break this into steps: model planning is turned off.*Planned as a single package\.$/);
    assert.equal(planned.approved, false, "a person still approves the plan");
  } finally {
    if (previous === undefined) delete process.env.DEVSTUDIO_PLANNER_HARNESS; else process.env.DEVSTUDIO_PLANNER_HARNESS = previous;
  }
});
