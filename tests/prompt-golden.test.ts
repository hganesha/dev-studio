import "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { planningPrompt } from "../packages/planning-engine/plan-proposer.ts";
import { BRIEF_SAMPLES, PLANNING_SAMPLES, SERVICE_SAMPLE } from "../packages/prompts/index.ts";
import { ModelSupervisor } from "../packages/planning-engine/model-supervisor.ts";
import { CliHarnessAdapter, renderTaskBrief, renderTaskFile } from "../adapters/harness-common/base.ts";
import { codexAdapter } from "../adapters/harness-codex/index.ts";
import { describeCriterion } from "../packages/verification-engine/verify.ts";
import type { RuntimeHandle, WorkPackage } from "../packages/contracts/index.ts";

/**
 * Golden tests: every prompt the platform sends a model, rendered for a fixed set of inputs and compared byte for byte with
 * a checked-in snapshot under tests/golden/prompts. A wording change must update the snapshot in the same commit, so the
 * diff shows exactly what a model will now read. Regenerate with UPDATE_GOLDEN=1 npm test, then review the diff.
 * The cases are the sample contexts of docs/prompt-plan.md §4.2 (packages/prompts/samples.ts), which the Studio previews too.
 */
const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), "golden", "prompts");
const UPDATE = process.env.UPDATE_GOLDEN === "1";

function golden(name: string, actual: string) {
  const file = join(GOLDEN, `${name}.txt`);
  if (UPDATE || !existsSync(file)) {
    if (!UPDATE) assert.fail(`missing snapshot ${file}; run with UPDATE_GOLDEN=1 to create it`);
    mkdirSync(GOLDEN, { recursive: true });
    writeFileSync(file, actual);
    return;
  }
  assert.equal(actual, readFileSync(file, "utf8"), `${name} differs from tests/golden/prompts/${name}.txt`);
}

// ───────── planning.decompose ─────────

const initiative = PLANNING_SAMPLES.single.initiative;

test("golden: planning prompt, one repository", () => {
  golden("planning.single", planningPrompt(PLANNING_SAMPLES.single));
});

test("golden: planning prompt, one repository without a verification command", () => {
  golden("planning.single-no-verify", planningPrompt(PLANNING_SAMPLES["single-no-verify"]));
});

test("golden: planning prompt, several repositories", () => {
  golden("planning.multi", planningPrompt(PLANNING_SAMPLES.multi));
});

test("golden: planning prompt, truncated listings", () => {
  golden("planning.truncated-single", planningPrompt(PLANNING_SAMPLES["truncated-single"]));
  golden("planning.truncated-multi", planningPrompt(PLANNING_SAMPLES["truncated-multi"]));
});

// ───────── planning.package-objective ─────────

test("golden: proposed package objective", () => {
  const template = { metadata: { id: "WP-01" }, spec: { title: "t", objective: "o", repositories: [{ id: "R1", baseline: "c" }],
    scope: { writable: ["**"], protected: [".github/**"] }, dependencies: [], acceptance: ["no_scope_violations"], verifyCommand: "npm test" } } as unknown as WorkPackage;
  const supervisor = new ModelSupervisor({} as any, { propose: async () => ({ raw: {}, via: "x" }) });
  const built: WorkPackage = (supervisor as any).build({ id: "WP-02", title: "Rate limiter", objective: "Add a token-bucket rate limiter in src/limit.js.",
    writable: ["src/limit.js"], protected: [], dependsOn: [], acceptance: [] }, [template], ["R1"], ["r1"], initiative.objective);
  golden("planning.package-objective", built.spec.objective);
});

// ───────── dispatch.task-brief ─────────

const BRIEFS = BRIEF_SAMPLES;

test("golden: task briefs", () => {
  for (const [name, ctx] of Object.entries(BRIEFS)) golden(`dispatch.task-brief.${name}`, renderTaskBrief(ctx));
  golden("dispatch.task-brief.review-reply.reply", renderTaskBrief(BRIEFS["review-reply"], "reply"));
});

// ───────── TASK.md with the services note ─────────

test("golden: TASK.md with and without isolated services", () => {
  golden("dispatch.task-file.services", renderTaskFile(BRIEFS.feature, SERVICE_SAMPLE));
  assert.equal(renderTaskFile(BRIEFS.feature), renderTaskBrief(BRIEFS.feature), "no services: TASK.md is the brief");
  assert.equal(renderTaskFile(BRIEFS.feature, []), renderTaskBrief(BRIEFS.feature));
});

// ───────── harness launch text ─────────

const runtime = (extra: Partial<RuntimeHandle> = {}): RuntimeHandle => ({ runtimeId: "RT-1", runtime: "docker", workspacePath: "/tmp/ws", env: {}, ...extra });

test("golden: CLI launch wrapper", async () => {
  let sent = "";
  const adapter = new CliHarnessAdapter({ id: "pi", binary: "pi", versionArgs: [], credentialEnv: [], credentialFiles: [],
    capabilities: { integration: { preferred: "x", fallback: "y" } } as any, normalize: () => [],
    buildArgs: prompt => { sent = prompt; return []; } });
  await adapter.prepare(BRIEFS["continuation-steering"], runtime());
  golden("dispatch.launch-wrapper", sent);
});

test("golden: Codex report suffix", () => {
  const buildArgs = (codexAdapter() as any).cfg.buildArgs as (prompt: string, cwd: string, runtime?: RuntimeHandle) => string[];
  golden("dispatch.codex-report-suffix", buildArgs("<brief>", "/workspace", runtime({ readOnlySource: true })).at(-1)!);
  assert.equal(buildArgs("<brief>", "/workspace", runtime()).at(-1), "<brief>", "change workflows get the brief alone");
});

// ───────── criteria.help ─────────

test("golden: acceptance criterion descriptions", () => {
  const names = ["no_scope_violations", "tests_pass", "tests_added", "no_secrets_added", "contracts_untouched", "version_raised",
    "new_tests_pass", "no_new_critical_findings", "api_contract_conformance", "custom_check"];
  golden("criteria.help", names.map(describeCriterion).join("\n") + "\n");
});
