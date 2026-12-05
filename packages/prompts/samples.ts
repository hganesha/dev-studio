import type { AgentContextBundle, ResourceBinding, WorkPackage } from "../contracts/index.ts";
import type { PromptId, PromptParams } from "./registry.ts";
import {
  codexReportView, launchWrapperView, packageObjectiveView, planningView, retryNoteView, servicesNoteView, taskBriefView,
  type PlanningInput, type PromptRepository, type RetryNoteInput,
} from "./views.ts";

/**
 * Named sample contexts for every prompt (docs/prompt-plan.md §4.2). The Studio previews against them, a save is checked
 * against all of them (§3.6), and the golden tests (tests/prompt-golden.test.ts) render the same cases, so a preview and a
 * snapshot cannot drift apart.
 */

// ───────── planning ─────────

const initiative = { title: "Retry and rate limits", objective: "Add a retry helper, a rate limiter and request logging to the HTTP client." };
const files = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}/file-${String(i).padStart(3, "0")}.ts`);
const twoRepositories: PromptRepository[] = [
  { name: "service", directory: "service", paths: ["package.json", "src/server.js", "src/routes/health.js", "test/health.test.js"], verifyCommand: "npm test" },
  { name: "web app", directory: "web_app", paths: ["package.json", "src/app.js", "src/status.js"] },
];

export const PLANNING_SAMPLES: Record<string, PlanningInput> = {
  single: { initiative, workflow: "feature", maxPackages: 8, verifyCommand: "npm test",
    paths: ["package.json", "README.md", "src/client.js", "src/util/strings.js", "test/client.test.js"] },
  "single-no-verify": { initiative, workflow: "fix", maxPackages: 3, paths: ["src/main.py", "tests/test_main.py"] },
  multi: { initiative, workflow: "feature", maxPackages: 8, paths: twoRepositories[0].paths, verifyCommand: "npm test", repositories: twoRepositories },
  "truncated-single": { initiative, workflow: "feature", maxPackages: 8, verifyCommand: "make check", paths: files("src", 320) },
  "truncated-multi": { initiative, workflow: "migration", maxPackages: 8, repositories: [
    { name: "api", directory: "api", paths: files("lib", 151), verifyCommand: "go test ./..." },
    { name: "api", directory: "api-2", paths: files("pkg", 150) },
  ] },
};

// ───────── task brief ─────────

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

export const BRIEF_SAMPLES: Record<string, AgentContextBundle> = {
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

export const SERVICE_SAMPLE: ResourceBinding[] = [
  { kind: "service", name: "postgres", endpoint: "127.0.0.1:55432", isolation: "container" },
  { kind: "service", name: "data.redis-cache", endpoint: "127.0.0.1:56379", isolation: "container" },
];

export const RETRY_SAMPLES: Record<string, RetryNoteInput> = {
  scope: { attempt: 1, kind: "scope", rationale: "changes escaped writable scope — retry with reinforced scope instructions",
    outsideScope: ["package.json (outside writable scope)", ".github/workflows/ci.yml (protected path modified)"] },
  implementation: { attempt: 2, kind: "implementation", rationale: "acceptance criteria not met — retry on fallback harness from checkpoint",
    failedChecks: ["tests_pass: 2 of 14 tests failed (test/client.test.js)"] },
};

const SAMPLE_RETRY_NOTE = "## Previous attempt\nAttempt 1 of this work package failed, and this attempt continues from where it stopped.\n" +
  "It changed files outside the writable scope.";

// ───────── samples per prompt ─────────

export interface PromptSample { name: string; label: string; view(params: PromptParams): object }

const LABELS: Record<string, string> = {
  single: "One repository", "single-no-verify": "One repository, no verification command", multi: "Two repositories",
  "truncated-single": "Large repository (listing truncated)", "truncated-multi": "Two large repositories (listings truncated)",
  feature: "Feature", "fix-probe": "Fix with a regression probe", "fix-probe-no-tests": "Fix with a probe, no test files",
  "review-file": "Review, report to a file", "review-reply": "Review, report in the reply", audit: "Audit",
  "shared-step": "Step across repositories", "upstream-dependency": "Step with an upstream dependency and a published package",
  "continuation-steering": "Continuation with steering", "kitchen-sink": "Performance with preview and publishing",
  "preview-no-build": "Preview without a build", "retry-scope": "Retry after a scope violation",
};

export function samplesFor(id: PromptId): PromptSample[] {
  const label = (name: string) => LABELS[name] ?? name;
  switch (id) {
    case "planning.decompose":
      return Object.entries(PLANNING_SAMPLES).map(([name, input]) => ({ name, label: label(name), view: params => planningView(input, params) }));
    case "planning.package-objective":
      return [{ name: "proposed", label: "A proposed package", view: () => packageObjectiveView({ objective: "Add a token-bucket rate limiter in src/limit.js.", request: initiative.objective }) }];
    case "dispatch.task-brief":
      return [
        ...Object.entries(BRIEF_SAMPLES).map(([name, ctx]) => ({ name, label: label(name), view: () => taskBriefView(ctx, { reportDelivery: "file" }) })),
        { name: "review-reply.reply", label: "Review, Codex App Server reply delivery", view: () => taskBriefView(BRIEF_SAMPLES["review-reply"], { reportDelivery: "reply" }) },
        { name: "retry-scope", label: label("retry-scope"), view: () => taskBriefView(BRIEF_SAMPLES.feature, { reportDelivery: "file", retryNote: SAMPLE_RETRY_NOTE }) },
      ];
    case "dispatch.launch-wrapper":
      return [{ name: "brief", label: "Any brief", view: () => launchWrapperView("# Work package WP-01 (rev 1) — Add request retries\n\n## Objective\nRetry failed HTTP requests.") }];
    case "dispatch.codex-report-suffix":
      return [{ name: "report", label: "A review's launch prompt", view: () => codexReportView("# Work package WP-01 (rev 1) — Review auth module\n\nThe full task brief is also available at .devstudio/TASK.md.") }];
    case "dispatch.services-note":
      return [
        { name: "services", label: "Two isolated services", view: () => servicesNoteView(SERVICE_SAMPLE) },
        { name: "none", label: "No services", view: () => servicesNoteView([]) },
      ];
    case "dispatch.retry-note":
      return Object.entries(RETRY_SAMPLES).map(([name, input]) => ({ name, label: `After a ${name} failure`, view: () => retryNoteView(input) }));
  }
}
