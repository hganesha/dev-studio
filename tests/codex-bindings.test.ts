import { DATA, waitFor } from "./helpers.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexAdapter } from "../adapters/harness-codex/index.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { checkedGit, ROOT } from "../packages/common/fsutil.ts";
import type { ExecutionEvidence } from "../packages/contracts/index.ts";
import { CODEX_BINDING_VERSION, supportsCodexBindings } from "../packages/skills/discovery.ts";
import { loadBundle } from "../packages/skills/bundles.ts";
import { lockEntry, resolveSkill } from "../packages/skills/lock.ts";
import { FINDINGS_VERIFIER, type FindingsReport } from "../packages/verification-engine/workflows.ts";

const version = (await codexAdapter().discover()).version;
const gate = supportsCodexBindings(version) ? false : `requires Codex ${CODEX_BINDING_VERSION}+, found ${version ?? "no binary"}`;
const command = (cmd: string) => ({ type: "function_call", name: "exec_command", call_id: cmd, arguments: JSON.stringify({ cmd }) });
const reply = (text: string) => ({ type: "message", role: "assistant", id: "answer", phase: "final_answer", content: [{ type: "output_text", text }] });
const line = "exports.total = (a, b) => a - b;";

test("review/start requires the approved workflow, a read-only review and a supported App Server", () => {
  const { bundle } = loadBundle("review-code");
  const entry = lockEntry({ id: "review.code", version: "1.0.0", description: "", requires: [], procedure: [], bundle: "review-code" });
  const request = { entry, bundle, harness: "codex", integrationId: "codex.app-server", readOnlyReview: true, harnessVersion: CODEX_BINDING_VERSION } as const;
  assert.equal(resolveSkill(request).binding?.kind, "native-workflow");
  for (const harnessVersion of [undefined, "0.172.9"]) {
    assert.equal(resolveSkill({ ...request, harnessVersion }).route, "task-brief");
    assert.equal(resolveSkill({ ...request, harnessVersion, entry: { ...entry, bindingPolicy: "native-required" } }).route, "blocked");
  }
  assert.equal(resolveSkill({ ...request, readOnlyReview: false }).route, "task-brief");
  assert.equal(resolveSkill({ ...request, integrationId: "codex.exec" }).route, "task-brief");
  const oldBundle = { ...bundle, bindings: bundle.bindings.filter(b => b.kind !== "native-workflow") };
  assert.equal(resolveSkill({ ...request, bundle: oldBundle }).route, "task-brief");
});

async function mock(t: TestContext, data: string, responses: object[]) {
  const base = join(data, "responses");
  writeFileSync(base + "-items.json", JSON.stringify(responses));
  writeFileSync(base + "-release", "");
  const child = spawn(process.execPath, [join(ROOT, "tests/fixtures/codex-responses.mjs"), base, "0"], { env: {}, stdio: "ignore" });
  const closed = once(child, "close");
  t.after(async () => { child.kill(); await closed; });
  await waitFor(() => existsSync(base + "-ready") && !!readFileSync(base + "-ready", "utf8"), 8000, 25);
  return codexAdapter({ mockProviderUrl: "http://127.0.0.1:" + readFileSync(base + "-ready", "utf8") + "/v1" });
}

async function exercise(t: TestContext, scenario: "skill" | "listed" | "clean" | "finding" | "edited" | "live") {
  const data = join(DATA, scenario);
  const source = join(data, "source");
  mkdirSync(source, { recursive: true });
  await checkedGit(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "math.js"), line + "\n");
  await checkedGit(source, "add", ".");
  await checkedGit(source, "-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "initial");
  const studio = await createPlatform({ dataDir: data });
  const review = scenario !== "skill" && scenario !== "listed";
  const finding = scenario === "finding";
  const result = { overall_correctness: finding ? "patch is incorrect" : "patch is correct",
    overall_explanation: finding ? "Incorrect total." : "No defects.", overall_confidence_score: 1,
    findings: finding ? [{ title: "[P1] Fix total", body: "It subtracts instead of adding.", priority: 1, confidence_score: 1,
      code_location: { absolute_file_path: "math.js", line_range: { start: 1, end: 1 } } }] : [] };
  if (scenario !== "live") studio.harnesses.codex = await mock(t, data, review
    ? [command("cat math.js"), reply(JSON.stringify(result))]
    : [...(scenario === "skill" ? [command("cat .agents/skills/fixture-skill-staging/SKILL.md")] : []), command("touch output"), reply("Done.")]);

  const runtime = studio.runtimes.native!;
  const write = runtime.writeInput!.bind(runtime);
  const methods: string[] = [];
  runtime.writeInput = async (rt, text) => {
    if (text) {
      const message = JSON.parse(text);
      methods.push(message.method);
      if (message.method === "review/start" && scenario === "edited") {
        // Simulate a source change despite the OS sandbox so the independent postcondition must catch it.
        writeFileSync(join(rt.workspacePath, "math.js"), "edited\n");
      }
      if (message.method === "turn/start" && !review) {
        const skill = message.params.input.find((entry: { type: string }) => entry.type === "skill");
        assert.equal(skill?.name, "fixture-skill-staging");
        assert.match(skill?.path, /\.agents\/skills\/fixture-skill-staging\/SKILL\.md$/);
      }
    }
    return write(rt, text);
  };
  const repo = await studio.registerRepository(source, undefined, { readOnly: review });
  const initiative = review ? await studio.createInitiative("Review math.js", "total should add both arguments. Review this calculation.", [repo.id], "review")
    : await studio.createInitiative("Create output", "Create a file named output", [repo.id], "feature", { test: "test -f output" });
  const plan = await studio.planInitiative(initiative.id);
  const wp = plan.packages[0];
  wp.spec.execution.maxAttempts = 1;
  if (!review) {
    const skill = studio.registry.skill("fixture.skill-staging")!;
    wp.spec.skills.push(skill.id);
    wp.spec.skillLock!.push(lockEntry(skill));
    wp.spec.scope = { writable: ["output"], protected: [] };
  }
  studio.approvePlan(plan.id);
  const ex = await studio.engine.dispatch(plan.id, wp.metadata.id,
    { harness: "codex", runnerId: studio.local.runnerId, network: "approved-registry" });
  t.after(async () => { if (studio.engine.activeCount()) await studio.engine.cancel(ex.executionId); });
  await waitFor(() => ["Failed", "Succeeded", "Cancelled"].includes(ex.state), scenario === "live" ? 145_000 : 40_000, 35);
  assert.equal(ex.integration?.id, "codex.app-server", ex.error);
  const evidence = studio.artifacts.getJson<ExecutionEvidence>(ex.evidenceRef ?? "");
  const fact = ex.skillEvidence?.[0];
  assert.equal(ex.state, scenario === "edited" ? "Failed" : "Succeeded", JSON.stringify({ error: ex.error,
    checks: evidence?.acceptanceValidation.checks, methods, fact }));
  assert.equal(fact?.invocation.requested, true);
  assert.equal(fact?.invocation.observed, scenario === "listed" ? "not-observed" : "observed", JSON.stringify(fact));
  if (!review) {
    assert.ok(methods.includes("skills/list"));
    assert.equal(fact?.advertised.state, "advertised");
    assert.equal(fact?.staged.intactAfterRun, true);
    assert.deepEqual(evidence?.changedFiles, ["output"]);
    return;
  }
  assert.ok(methods.includes("review/start") && !methods.includes("turn/start"));
  assert.equal(fact?.resolution.binding?.kind, "native-workflow");
  if (scenario === "edited") {
    assert.deepEqual(evidence?.changedFiles, ["math.js"]);
    assert.equal(ex.reportRef, undefined);
    return;
  }
  assert.equal(evidence?.acceptanceValidation.checks.find(c => c.name === FINDINGS_VERIFIER)?.passed, true);
  const report = studio.artifacts.getJson<FindingsReport>(ex.reportRef!)!;
  assert.deepEqual(report.reviewedPaths, ["math.js"]);
  assert.deepEqual(evidence?.changedFiles, []);
  if (scenario === "finding") assert.deepEqual(report.findings, [{ path: "math.js", line: 1, severity: "high",
    summary: "[P1] Fix total: It subtracts instead of adding.", evidence: line }]);
  if (scenario === "clean") assert.deepEqual(report.findings, []);
  if (scenario === "live") t.diagnostic(`Codex ${version}: ${report.findings.length} verified findings, zero source edits`);
}

for (const scenario of ["skill", "listed", "clean", "finding", "edited"] as const) {
  test(`Codex App Server native binding with mock Responses: ${scenario}`, { skip: gate, timeout: 60_000 }, t => exercise(t, scenario));
}
test("live Codex App Server review of a disposable test repository", {
  skip: gate || (process.env.DEVSTUDIO_TEST_CODEX_REVIEW_LIVE !== "1" && "set DEVSTUDIO_TEST_CODEX_REVIEW_LIVE=1 for a live model call"),
  timeout: 180_000,
}, t => exercise(t, "live"));
