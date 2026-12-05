import "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { planningPrompt, type PromptRepository } from "../packages/planning-engine/plan-proposer.ts";
import { ModelSupervisor } from "../packages/planning-engine/model-supervisor.ts";
import { CliHarnessAdapter, renderTaskBrief, renderTaskFile } from "../adapters/harness-common/base.ts";
import { codexAdapter } from "../adapters/harness-codex/index.ts";
import { describeCriterion } from "../packages/verification-engine/verify.ts";
import type { AgentContextBundle, RuntimeHandle, WorkPackage } from "../packages/contracts/index.ts";

/**
 * Golden tests: every prompt the platform sends a model, rendered for a fixed set of inputs and compared byte for byte with
 * a checked-in snapshot under tests/golden/prompts. A wording change must update the snapshot in the same commit, so the
 * diff shows exactly what a model will now read. Regenerate with UPDATE_GOLDEN=1 npm test, then review the diff.
 * The cases are the sample contexts of docs/prompt-plan.md §4.2.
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

const initiative = { title: "Retry and rate limits", objective: "Add a retry helper, a rate limiter and request logging to the HTTP client." } as any;

test("golden: planning prompt, one repository", () => {
  golden("planning.single", planningPrompt({ initiative, workflow: "feature", maxPackages: 8, verifyCommand: "npm test",
    paths: ["package.json", "README.md", "src/client.js", "src/util/strings.js", "test/client.test.js"] }));
});

test("golden: planning prompt, one repository without a verification command", () => {
  golden("planning.single-no-verify", planningPrompt({ initiative, workflow: "fix", maxPackages: 3, paths: ["src/main.py", "tests/test_main.py"] }));
});

test("golden: planning prompt, several repositories", () => {
  const repositories: PromptRepository[] = [
    { name: "service", directory: "service", paths: ["package.json", "src/server.js", "src/routes/health.js", "test/health.test.js"], verifyCommand: "npm test" },
    { name: "web app", directory: "web_app", paths: ["package.json", "src/app.js", "src/status.js"] },
  ];
  golden("planning.multi", planningPrompt({ initiative, workflow: "feature", maxPackages: 8, paths: repositories[0].paths, verifyCommand: "npm test", repositories }));
});

test("golden: planning prompt, truncated listings", () => {
  const files = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}/file-${String(i).padStart(3, "0")}.ts`);
  golden("planning.truncated-single", planningPrompt({ initiative, workflow: "feature", maxPackages: 8, verifyCommand: "make check", paths: files("src", 320) }));
  golden("planning.truncated-multi", planningPrompt({ initiative, workflow: "migration", maxPackages: 8, repositories: [
    { name: "api", directory: "api", paths: files("lib", 151), verifyCommand: "go test ./..." },
    { name: "api", directory: "api-2", paths: files("pkg", 150) },
  ] }));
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

function wp(spec: Partial<WorkPackage["spec"]> = {}, id = "WP-01"): WorkPackage {
  return {
    apiVersion: "devstudio/v1", kind: "WorkPackage", metadata: { id, initiativeId: "INI-1", revision: 2 },
    spec: {
      title: "Add request retries", type: "implementation", repositories: [{ id: "R1", baseline: "abc123" }],
      objective: "Retry failed HTTP requests up to three times with exponential backoff.",
      dependencies: [], scope: { writable: ["src/**", "test/**"], protected: [".github/**", "package-lock.json"] },
      workflow: "feature", skills: [], capabilities: [], acceptance: ["no_scope_violations", "tests_pass"],
      execution: { preferredHarness: "claude", fallbackHarnesses: [], maxAttempts: 2, timeoutMinutes: 30 },
      delivery: { strategy: "local-commit", approvalRequired: true }, verifyCommand: "npm test",
      ...spec,
    },
  } as WorkPackage;
}
function bundle(w: WorkPackage, extra: Partial<AgentContextBundle> = {}): AgentContextBundle {
  return { workPackage: w, repositorySnapshot: "SNAP-1", architectureRefs: [], contractRefs: [], decisionRefs: [], dependencyArtifactRefs: [],
    codingStandards: [], acceptanceCriteria: w.spec.acceptance, allowedCapabilities: [], executionPolicyRef: "POL-1", ...extra };
}
const procedure = (id: string, workflow: string) => ({ id, version: "1.0.0", description: "d", requires: [], workflow, digest: "sha256:0f1e2d",
  procedure: ["Read the scope and the repository instructions.", "Make the change.", "Run the verification command."] });

const BRIEFS: Record<string, AgentContextBundle> = {
  feature: bundle(wp({ skillLock: [procedure("workflow.feature", "feature")] as any, acceptance: ["no_scope_violations", "tests_pass", "new_tests_pass", "tests_added", "custom_gate"] }),
    { codingStandards: ["AGENTS.md", "docs/style.md"] }),
  "fix-probe": bundle(wp({ title: "Fix empty greeting", workflow: "fix", objective: "greet('') returns 'Hello, undefined'.",
    skillLock: [procedure("workflow.fix", "fix")] as any,
    checks: { probe: "node test/greeting.test.js", expectedFailure: "AssertionError", testFiles: ["test/greeting.test.js"] } })),
  "fix-probe-no-tests": bundle(wp({ workflow: "fix", checks: { probe: "make repro", expectedFailure: "exit 2" } })),
  "review-file": bundle(wp({ title: "Review auth module", workflow: "review", output: "report", scope: { writable: [], protected: ["**"] }, verifyCommand: undefined,
    acceptance: ["no_scope_violations"], checks: { test: "npm test" } })),
  "review-reply": bundle(wp({ title: "Review auth module", workflow: "review", output: "report", scope: { writable: [], protected: ["**"] }, verifyCommand: undefined, acceptance: [] })),
  audit: bundle(wp({ title: "Audit access controls", workflow: "audit", output: "report", scope: { writable: [], protected: ["**"] }, verifyCommand: undefined,
    acceptance: [], checks: { controls: ["AC-1", "AC-2"] } })),
  "shared-step": bundle(wp({ title: "Health endpoint and status badge", repositories: [{ id: "R1", baseline: "a", dir: "api" }, { id: "R2", baseline: "b", dir: "web" }],
    scope: { writable: ["api/src/**", "web/src/**"], protected: ["api/.github/**", "web/.github/**"] }, verifyCommand: "(cd api && npm test) && (cd web && npm test)" }), {
    workspaceLayout: [{ dir: "api", repository: "api", access: "write" }, { dir: "web", repository: "web", access: "write" }, { dir: "shared-lib", repository: "shared-lib", access: "read" }] }),
  "upstream-dependency": bundle(wp({ title: "Show service health", dependencies: [{ package: "WP-01", condition: "integrated" }],
    publish: { registry: "https://npm.example.com/" } }, "WP-02"), {
    dependencyArtifactRefs: ["artifact://sha256/9a8b7c"],
    dependencyInputs: [
      { package: "WP-01", condition: "integrated", commit: "deadbeef", evidenceRef: "artifact://sha256/9a8b7c",
        upstream: { repository: "api", title: "Add /health endpoint", changedFiles: ["src/routes/health.js", "test/health.test.js"],
          package: { name: "@acme/api-client", version: "1.4.0", registry: "https://npm.example.com/" } } },
      { package: "WP-03", condition: "integrated", contract: "contracts/health.yaml", digest: "sha256:c0ffee" },
      { package: "WP-04", condition: "integrated", upstream: { repository: "docs", title: "Document health", changedFiles: [] } },
    ] }),
  "continuation-steering": bundle(wp({ repositories: [{ id: "R1", baseline: "abc", branch: "feature/retries", folder: "packages/client" }] }), {
    priorCheckpointRef: "CKP-42", steering: ["Prefer the existing backoff helper in src/util.", "Do not touch the public API."] }),
  "kitchen-sink": bundle(wp({ title: "Speed up the parser", workflow: "performance", verifyCommand: undefined,
    checks: { probe: "node bench.js", samples: 5, metricUnit: "ms", direction: "lower", minimumImprovementPct: 10, preview: { path: "dist/index.html", build: "npm run build" } },
    publish: { registry: "https://registry.example.com/" } }), {
    repositoryKnowledge: { id: "RKP-1", repositoryId: "R1", commitSha: "abc", rkpHash: "h", summaryRef: "artifact://sha256/rkp" },
    codingStandards: ["CLAUDE.md"], acceptanceCriteria: [] }),
  "preview-no-build": bundle(wp({ workflow: "feature", checks: { preview: { path: "out/index.html" } } })),
};

test("golden: task briefs", () => {
  for (const [name, ctx] of Object.entries(BRIEFS)) golden(`dispatch.task-brief.${name}`, renderTaskBrief(ctx));
  golden("dispatch.task-brief.review-reply.reply", renderTaskBrief(BRIEFS["review-reply"], "reply"));
});

// ───────── TASK.md with the services note ─────────

test("golden: TASK.md with and without isolated services", () => {
  golden("dispatch.task-file.services", renderTaskFile(BRIEFS.feature, [
    { kind: "service", name: "postgres", endpoint: "127.0.0.1:55432", isolation: "container" },
    { kind: "service", name: "data.redis-cache", endpoint: "127.0.0.1:56379", isolation: "container" },
  ]));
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
