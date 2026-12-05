import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPlatform, type Platform } from "../apps/control-plane/src/platform.ts";
import type { ExecutionPlan, WorkflowChecks, ExecutionEvidence } from "../packages/contracts/index.ts";
import { checkedGit } from "../packages/common/fsutil.ts";
import { changeVerifiers } from "../packages/verification-engine/comparison.ts";
import { packageKey } from "../packages/persistence/store.ts";

async function repository(p: Platform, name: string, files: Record<string, string>, readOnly = false) {
  const path = join(DATA, name);
  mkdirSync(path);
  for (const [file, contents] of Object.entries(files)) writeFileSync(join(path, file), contents);
  await checkedGit(path, "init", "-q", "-b", "main");
  await checkedGit(path, "add", "-A");
  await checkedGit(path, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "pinned input");
  return p.registerRepository(path, name, { readOnly });
}

function fixture(plan: ExecutionPlan, index: number, edits: { path: string; content: string }[] = [], report?: unknown) {
  const wp = plan.packages[index];
  wp.spec.execution.maxAttempts = 1;
  wp.spec.execution.fixture = { stepDelayMs: 5, edits, report };
  return wp;
}

async function execute(p: Platform, plan: ExecutionPlan, index = 0) {
  const ex = await p.engine.dispatch(plan.id, plan.packages[index].metadata.id, { harness: "fixture" });
  await waitFor(() => ["Succeeded", "Failed"].includes(ex.state), 20_000, 20);
  assert.equal(ex.state, "Succeeded", ex.error);
  assert.ok(ex.evidenceRef);
  return ex;
}

test("conversion and modernization compare candidate output with baseline and enforce compatibility", async () => {
  const p = await createPlatform({ dataDir: DATA });
  const repo = await repository(p, "port", { "source.cjs": 'console.log(JSON.stringify([{case:"empty",exit:2},{case:"typed",value:4}]));' });
  const checks = { probe: "node source.cjs", targetProbe: "node target.cjs" };
  const ini = await p.createInitiative("Port command", "Match supported fixture behavior", [repo.id], "conversion", checks);
  const plan = await p.planInitiative(ini.id);
  fixture(plan, 0, [{ path: "target.cjs", content: 'console.log(JSON.stringify([{exit:2,case:"empty"},{value:4,case:"typed"}]));' }]);
  p.approvePlan(plan.id);
  const execution = await execute(p, plan);
  const batch = p.integration.enqueue(ini.id, [execution.changeSetId!]);
  await p.integration.process(batch.id);
  assert.equal(batch.state, "published");
  assert.ok(batch.steps.some(step => step.step === "validate" && step.detail.includes("parity@1")));
  const upgrade = await p.createInitiative("Modernize command", "Keep the supported interface", [repo.id], "modernization",
    { probe: checks.probe, compatibility: [{ name: "legacy callers", command: "node source.cjs" }] });
  const upgradePlan = await p.planInitiative(upgrade.id);
  const wp = fixture(upgradePlan, 0, [{ path: "source.cjs", content: 'const cases = [{case:"empty",exit:2},{case:"typed",value:4}]; console.log(JSON.stringify(cases));' }]);
  p.approvePlan(upgradePlan.id);
  const improved = await execute(p, upgradePlan);
  const stored = p.artifacts.getJson<ExecutionEvidence>(improved.evidenceRef!);
  assert.ok(stored?.workflowEvidence);
  const parity = changeVerifiers.get("parity@1")!;
  const attempt = await parity(wp, { source: repo.path, baseline: "base", candidate: "candidate", artifacts: p.artifacts,
    run: async (commit, command) => ({ code: command === checks.probe && commit === "candidate" ? 1 : 0, stdout: '{"answer":4}', stderr: "" }) });
  assert.equal(attempt.passed, false);
});

test("performance records repeated measurements and requires correctness and threshold", async () => {
  const p = await createPlatform({ dataDir: DATA });
  const repo = await repository(p, "benchmark", { "score": "100", "workload": "pinned" });
  const checks: WorkflowChecks = {
    probe: 'printf \'{"value":%s,"unit":"ms"}\\n\' "$(cat score)"', test: 'test "$(cat workload)" = pinned',
    inputFiles: ["workload"], direction: "lower", minimumImprovementPct: 20, samples: 3, metricUnit: "ms",
  };
  const ini = await p.createInitiative("Speed up workload", "Use the pinned fixture size", [repo.id], "performance", checks);
  const plan = await p.planInitiative(ini.id);
  const wp = fixture(plan, 0, [{ path: "score", content: "70" }]);
  p.approvePlan(plan.id);
  const ex = await execute(p, plan);
  const ev = p.artifacts.getJson<ExecutionEvidence>(ex.evidenceRef!)!;
  const result = p.artifacts.getJson<any>(ev.workflowEvidence!.uri);
  assert.equal(result.verifier, "benchmark@1");
  assert.equal(result.raw.baseline.length, 3);
  assert.equal(result.raw.result.length, 3);
  assert.equal(result.raw.improvementPct, 30);
  const benchmark = changeVerifiers.get("benchmark@1")!;
  const rejected = await benchmark(wp, {
    source: repo.path, baseline: "base", candidate: "candidate", artifacts: p.artifacts,
    run: async (commit, command) => ({
      code: 0,
      stdout: command === checks.probe ? JSON.stringify({ value: commit === "base" ? 100 : 90, unit: "ms" }) : "",
      stderr: "",
    }),
  });
  assert.equal(rejected.passed, false);
});

test("cross-repository migration waits for reconciled and recovered producer evidence", async () => {
  const p = await createPlatform({ dataDir: DATA });
  const producer = await repository(p, "producer", { "fixtures.json": '[{"id":1,"amount":10}]' });
  const consumer = await repository(p, "consumer", { "fixtures.json": '[{"id":2,"amount":22}]' });
  const checks: WorkflowChecks = {
    migrationOrder: [producer.id, consumer.id], inputFiles: ["fixtures.json"],
    prepare: "cp fixtures.json .devstudio/source.json", sourceProbe: "cat .devstudio/source.json",
    probe: "sh migrate.sh", targetProbe: "cat .devstudio/target.json",
    recover: "mv .devstudio/target.json .devstudio/source.json",
  };
  const ini = await p.createInitiative("Migrate records", "Prove reconciliation and recovery for each stage", [consumer.id, producer.id], "migration", checks);
  const plan = await p.planInitiative(ini.id);
  const edits = [{ path: "migrate.sh", content: "mv .devstudio/source.json .devstudio/target.json\n" }];
  // the consumer builds against the producer's integrated code, so it works in a shared workspace where its files sit under its directory
  const first = fixture(plan, 0, edits), second = fixture(plan, 1, edits.map(edit => ({ ...edit, path: `consumer/${edit.path}` })));
  p.approvePlan(plan.id);
  assert.equal(first.spec.repositories[0].id, producer.id);
  await assert.rejects(p.engine.dispatch(plan.id, second.metadata.id, { harness: "fixture" }), /must be integrated/);
  const firstRun = await execute(p, plan);
  const batch = p.integration.enqueue(ini.id, [firstRun.changeSetId!]);
  await p.integration.process(batch.id);
  assert.equal(batch.state, "published");
  const secondRun = await execute(p, plan, 1);
  const input = secondRun.dependencyInputs?.[0];
  assert.equal(input?.commit, batch.acceptedHead);
  assert.equal(p.artifacts.getJson<any>(input!.evidenceRef!).verifier, "rehearsal@1");
  assert.equal(p.store.state.packageStates[packageKey(plan.id, second.metadata.id)].state, "IntegrationQueued");
  assert.deepEqual(secondRun.workspaceMembers?.map(m => [m.name, m.access]), [["consumer", "write"], ["producer", "read"]], "the migration check ran with the producer's code mounted");
});

test("audit publishes source-checked control evidence and rejects missing controls", async () => {
  const p = await createPlatform({ dataDir: DATA });
  const repo = await repository(p, "audit", { "policy.txt": "encrypt=true\n" }, true);
  const ini = await p.createInitiative("Audit controls", "Inspect repository controls", [repo.id], "audit", { controls: ["encryption", "recovery"] });
  const plan = await p.planInitiative(ini.id);
  const report = {
    reviewedPaths: ["policy.txt"], findings: [],
    controls: [
      { id: "encryption", status: "passed", summary: "Repository enables encryption", citations: [{ path: "policy.txt", line: 1, evidence: "encrypt=true" }] },
      { id: "recovery", status: "unassessed", summary: "Runtime recovery requires operator evidence", citations: [] },
    ],
  };
  fixture(plan, 0, [], report);
  p.approvePlan(plan.id);
  const ex = await execute(p, plan);
  const result = p.artifacts.getJson<any>(ex.reportRef!);
  assert.deepEqual(result.controls.map((c: any) => c.status), ["passed", "unassessed"]);
  assert.equal(ex.changeSetId, undefined);
  const revised = await p.planInitiative(ini.id);
  const bad = fixture(revised, 0, [], { ...report, controls: report.controls.slice(0, 1) });
  p.approvePlan(revised.id);
  const failed = await p.engine.dispatch(revised.id, bad.metadata.id, { harness: "fixture" });
  await waitFor(() => failed.state === "Failed", 10_000, 20);
  assert.equal(failed.reportRef, undefined);
  const evidence = p.artifacts.getJson<ExecutionEvidence>(failed.evidenceRef!)!;
  assert.match(evidence.acceptanceValidation.checks.find(check => check.name === "control-evidence@1")!.detail, /exactly one assessment/);
});
