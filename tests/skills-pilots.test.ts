import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { checkedGit } from "../packages/common/fsutil.ts";
import { digestOf } from "../packages/common/canonical.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { BUNDLES_DIR, loadBundle, loadBundles, lockDigestHolds, lockEntry, parseFrontmatter, resolveSkill } from "../packages/skills/index.ts";
import type { ExecutionAttempt, ExecutionEvidence, WorkPackage } from "../packages/contracts/index.ts";

/**
 * B4 (docs/workchunk-b-scope-and-skills.md): the two pilot bundles, review.code and ui.design, load, validate with no
 * proposed behaviour, lock, stage on the fixture and verify. A review plan locks review.code next to its unchanged
 * workflow skill, and the existing findings@1 verifier accepts the fixture's report, including an empty one, with zero
 * source edits and the staged bundle absent from the change.
 */
type Studio = Awaited<ReturnType<typeof createPlatform>>;
const finished = (ex: ExecutionAttempt) => ["Succeeded", "Failed", "Cancelled"].includes(ex.state);
const PILOTS = { "review.code": "review-code", "ui.design": "ui-design" } as const;
const REVIEW_DIGEST = "sha256:55aa3d14b578fb6e402466b964f45e73ee1c2f0c984c1b124e3792866e5aa4ac"; // workflow.review, as main produced it

// Review packages are analysis work, which requires search.code (ripgrep). Where the host has no rg binary on PATH, put a
// version-only stand-in first so the local runner is eligible; the fixture harness never searches.
if (spawnSync("rg", ["--version"]).status !== 0) {
  const bin = join(DATA, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "rg"), "#!/bin/sh\necho 'ripgrep 14.1.0'\n");
  chmodSync(join(bin, "rg"), 0o755);
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
}

async function repository(studio: Studio, name: string, files: Record<string, string>) {
  const source = join(DATA, name);
  mkdirSync(source);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(source, path, ".."), { recursive: true });
    writeFileSync(join(source, path), content);
  }
  await checkedGit(source, "init", "-q", "-b", "main");
  await checkedGit(source, "add", "-A");
  await checkedGit(source, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  return studio.registerRepository(source, name);
}

async function run(studio: Studio, planId: string, wp: WorkPackage) {
  studio.approvePlan(planId);
  const ex = await studio.engine.dispatch(planId, wp.metadata.id, { harness: "fixture" });
  await waitFor(() => finished(ex), 60_000, 20);
  return ex;
}

// ───────── load and validate ─────────

test("both pilot bundles load, validate with no proposed behaviour, and bind skill files for Claude and the fixture only", () => {
  assert.deepEqual(loadBundles().problems, []);
  for (const [skillId, id] of Object.entries(PILOTS)) {
    const { bundle } = loadBundle(id);
    assert.equal(bundle.skillId, skillId);
    assert.equal(bundle.origin, "studio-authored");
    assert.equal(bundle.license, "Apache-2.0");
    assert.equal(bundle.bindingPolicy, "brief-fallback-allowed");
    assert.deepEqual(bundle.proposedBehaviour, [], `${id} proposes no tools, hooks, model, fork or dynamic command`);
    const skillMd = readFileSync(join(BUNDLES_DIR, id, "SKILL.md"), "utf8");
    const fm = parseFrontmatter(skillMd)!;
    assert.deepEqual(Object.keys(fm.data).sort(), ["description", "name"], "frontmatter carries only name and description");
    assert.match(bundle.description, /Use when /, `${id} says when to use it`);
    assert.ok(skillMd.split("\n").length < 150, `${id} SKILL.md stays concise`);
    assert.deepEqual(bundle.bindings.map(b => [b.integrationId, b.kind, b.stagedPath ?? null]), [
      ["claude.cli", "skill-file", `.claude/skills/${id}`], ["fixture.cli", "skill-file", `.claude/skills/${id}`],
      ["codex.app-server", "task-brief", null], ["codex.exec", "task-brief", null], ["opencode.cli", "task-brief", null], ["pi.cli", "task-brief", null],
    ]);
    assert.ok(!bundle.bindings.some(b => b.kind === "native-workflow"), "Codex review/start is wave 2");
  }
  assert.deepEqual(loadBundle("review-code").bundle.files.map(f => f.path), ["SKILL.md", "references/examples.md"]);
});

test("pilot bindings resolve natively on claude.cli and fixture.cli and through an approved brief elsewhere", () => {
  for (const [skillId, id] of Object.entries(PILOTS)) {
    const { bundle } = loadBundle(id);
    const entry = { ...lockEntry({ id: skillId, version: "1.0.0", description: "", requires: [], procedure: [] }), bundleDigest: bundle.bundleDigest, bindingPolicy: "brief-fallback-allowed" as const };
    for (const [harness, integrationId] of [["claude", "claude.cli"], ["fixture", "fixture.cli"]] as const) {
      const r = resolveSkill({ entry, bundle, harness, integrationId, runner: { runnerId: "local", remote: false, runtime: "native" } });
      assert.deepEqual([r.route, r.binding?.stagedPath], ["native", `.claude/skills/${id}`]);
    }
    for (const [harness, integrationId] of [["codex", "codex.app-server"], ["codex", "codex.exec"], ["opencode", "opencode.cli"], ["pi", "pi.cli"]] as const) {
      const r = resolveSkill({ entry, bundle, harness, integrationId });
      assert.deepEqual([r.route, r.binding?.kind, r.fallbackReason], ["task-brief", "task-brief", undefined], `${id} on ${integrationId} is an approved brief, not a fallback`);
      assert.equal(resolveSkill({ entry: { ...entry, bindingPolicy: "native-required" }, bundle, harness, integrationId }).route, "blocked");
    }
  }
});

// ───────── lock ─────────

test("a review plan locks review.code with its bundle digest next to the unchanged workflow skill; other workflows are untouched", { timeout: 60_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "lock"), reconcile: false });
  const repo = await repository(studio, "lock-source", { "money.js": "exports.total = (a, b) => a - b;\n" });
  const plan = await studio.planInitiative((await studio.createInitiative("Review", "Review totals", [repo.id], "review")).id);
  const [wp] = plan.packages;
  assert.deepEqual(wp.spec.skills, ["workflow.review", "review.code"]);
  const [workflow, review] = wp.spec.skillLock!;
  assert.equal(workflow.id, "workflow.review");
  assert.equal(workflow.digest, REVIEW_DIGEST, "the workflow skill keeps the digest main produced");
  assert.equal(workflow.bundleDigest, undefined);
  assert.equal(review.id, "review.code");
  assert.equal(review.bundle, "review-code");
  assert.equal(review.bundleDigest, loadBundle("review-code").bundle.bundleDigest);
  assert.equal(review.bindingPolicy, "brief-fallback-allowed");
  assert.equal(review.digest, digestOf(studio.registry.skill("review.code")));
  assert.ok(lockDigestHolds(review));
  assert.equal(review.verifier, "findings@1");

  // feature plans lock only their workflow skill, exactly as before; nothing links ui.design to a workflow
  const feature = await studio.planInitiative((await studio.createInitiative("Feature", "Add a total", [repo.id], "feature", { test: "true" })).id);
  assert.deepEqual(feature.packages[0].spec.skillLock!.map(e => [e.id, e.bundleDigest]), [["workflow.feature", undefined]]);
  assert.deepEqual(studio.registry.listSkills().filter(s => s.workflows?.length).map(s => [s.id, s.workflows]), [["review.code", ["review"]]]);

  // ui.design is registered with its requirement and lockable on its own
  const ui = studio.registry.skill("ui.design")!;
  assert.deepEqual(ui.requires, [{ capability: "screenshot.capture", versionConstraint: undefined }]);
  const uiLock = lockEntry(ui);
  assert.equal(uiLock.bundleDigest, loadBundle("ui-design").bundle.bundleDigest);
  assert.ok(lockDigestHolds(uiLock));
});

// ───────── stage and verify on the fixture ─────────

const SOURCE = {
  "src/money.js": "exports.total = (a, b) => a - b;\n",
  "test/money.test.js": "const { total } = require('../src/money.js');\nif (total(4, 3) !== 7) throw new Error('wrong total');\n",
};
const STAGED = ".claude/skills/review-code";

async function reviewRun(studio: Studio, name: string, report: unknown) {
  const repo = await repository(studio, name, SOURCE);
  const plan = await studio.planInitiative((await studio.createInitiative("Review totals", "Review the total calculation", [repo.id], "review")).id);
  const [wp] = plan.packages;
  wp.spec.execution.maxAttempts = 1;
  wp.spec.execution.fixture = { stepDelayMs: 5, report };
  const ex = await run(studio, plan.id, wp);
  return { ex, wp, workspace: join(studio.dataDir, "workspaces", ex.workspaceId!) };
}

test("a fixture review stages review-code and the findings@1 verifier accepts its report with zero source edits", { timeout: 120_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "review"), reconcile: false });
  const { ex, wp, workspace } = await reviewRun(studio, "review-source", {
    reviewedPaths: ["src/money.js", "test/money.test.js"],
    findings: [{ path: "src/money.js", line: 1, severity: "high", summary: "total() subtracts its second operand.", evidence: "(a, b) => a - b" }],
  });
  assert.equal(ex.state, "Succeeded", ex.error);

  // staged read-only from the approved digest, and absent from the change
  assert.equal(readFileSync(join(workspace, STAGED, "SKILL.md"), "utf8"), readFileSync(join(BUNDLES_DIR, "review-code", "SKILL.md"), "utf8"));
  assert.ok(existsSync(join(workspace, STAGED, "references/examples.md")));
  assert.equal(statSync(join(workspace, STAGED, "SKILL.md")).mode & 0o222, 0);
  assert.equal(ex.changeSetId, undefined, "a review produces no change set");
  const evidence = studio.artifacts.getJson<ExecutionEvidence>(ex.evidenceRef!)!;
  assert.deepEqual((evidence as any).changedFiles, []);
  assert.equal((await checkedGit(workspace, "status", "--porcelain", "--untracked-files=all")).split("\n").filter(l => l.includes(".claude")).length, 0,
    "Git does not see the staged bundle");
  const findings = evidence.acceptanceValidation.checks.find(c => c.name === "findings@1")!;
  assert.equal(findings.passed, true, findings.detail);
  assert.match(findings.detail!, /1 finding\(s\) checked against 2 reviewed file\(s\)/);
  assert.equal(studio.artifacts.getJson<any>(ex.reportRef!).findings[0].evidence, "(a, b) => a - b");

  // evidence: staged natively on the fixture, verified by findings@1; the workflow skill runs as before
  assert.deepEqual(ex.skillEvidence!.map(e => e.skillId), ["review.code"]);
  const [fact] = ex.skillEvidence!;
  assert.equal(fact.bundleDigest, wp.spec.skillLock!.find(e => e.id === "review.code")!.bundleDigest);
  assert.equal(fact.resolution.route, "native");
  assert.equal(fact.staged.state, "staged");
  assert.equal(fact.staged.path, STAGED);
  assert.equal(fact.staged.intactAfterRun, true);
  assert.deepEqual([fact.verified.state, fact.verified.verifier], ["passed", "findings@1"]);

  // the brief carries both approved procedures and names the staged skill
  const task = readFileSync(join(workspace, ".devstudio", "TASK.md"), "utf8");
  assert.match(task, /workflow\.review@1\.0\.0[\s\S]*review\.code@1\.0\.0/);
  assert.match(task, /## Skills\n- review\.code@1\.0\.0 is staged as a skill at \.claude\/skills\/review-code\/SKILL\.md/);
  assert.match(task, /Deliver \.devstudio\/findings\.json\./);
});

test("an empty clean report passes; a report that cites the staged skill instead of the snapshot is rejected", { timeout: 120_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "clean"), reconcile: false });
  const clean = await reviewRun(studio, "clean-source", { reviewedPaths: ["src/money.js"], findings: [] });
  assert.equal(clean.ex.state, "Succeeded", clean.ex.error);
  const check = studio.artifacts.getJson<ExecutionEvidence>(clean.ex.evidenceRef!)!.acceptanceValidation.checks.find(c => c.name === "findings@1")!;
  assert.deepEqual([check.passed, check.detail], [true, "0 finding(s) checked against 1 reviewed file(s)"]);
  assert.deepEqual(studio.artifacts.getJson<any>(clean.ex.reportRef!).findings, []);
  assert.equal(clean.ex.skillEvidence![0].verified.state, "passed");

  const cited = await reviewRun(studio, "cited-source", { reviewedPaths: [`${STAGED}/SKILL.md`], findings: [] });
  assert.equal(cited.ex.state, "Failed");
  const rejected = studio.artifacts.getJson<ExecutionEvidence>(cited.ex.evidenceRef!)!.acceptanceValidation.checks.find(c => c.name === "findings@1")!;
  assert.equal(rejected.passed, false);
  assert.match(rejected.detail!, /not a regular file in the approved source: \.claude\/skills\/review-code\/SKILL\.md/);
  assert.equal(cited.ex.skillEvidence![0].verified.state, "failed");
});

test("ui-design stages on the fixture beside a static UI preview and stays out of the change", { timeout: 120_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "ui"), reconcile: false });
  const repo = await repository(studio, "ui-source", { "README.md": "# ui\n" });
  const plan = await studio.planInitiative((await studio.createInitiative("Sign-up flow", "Design the sign-up flow and its states", [repo.id], "feature", {
    test: "test -f index.html", preview: { path: "index.html" } })).id);
  const [wp] = plan.packages;
  wp.spec.scope = { writable: ["index.html"], protected: [] };
  wp.spec.execution.maxAttempts = 1;
  wp.spec.execution.fixture = { stepDelayMs: 5, edits: [{ path: "index.html", content:
    "<style>section{padding:16px}</style><section><h2>Step 1 · Sign up</h2></section><section><h2>Loading</h2></section>" +
    "<section><h2>Empty</h2></section><section><h2>Error</h2></section><section><h2>Success</h2></section>" }] };
  // Locked without adding ui.design to wp.spec.skills: its screenshot.capture requirement would need a Playwright runner,
  // which this suite does not provide. Staging, the brief and evidence are what this test proves.
  wp.spec.skillLock!.push(lockEntry(studio.registry.skill("ui.design")!));
  const ex = await run(studio, plan.id, wp);
  assert.equal(ex.state, "Succeeded", ex.error);
  const workspace = join(studio.dataDir, "workspaces", ex.workspaceId!);
  assert.equal(readFileSync(join(workspace, ".claude/skills/ui-design/SKILL.md"), "utf8"), readFileSync(join(BUNDLES_DIR, "ui-design", "SKILL.md"), "utf8"));
  const cs = studio.store.state.changeSets[ex.changeSetId!];
  assert.deepEqual(cs.changedFiles, ["index.html"]);
  assert.doesNotMatch(studio.artifacts.get(cs.diffRef)!.toString("utf8"), /\.claude/);
  const evidence = studio.artifacts.getJson<ExecutionEvidence>(ex.evidenceRef!)!;
  assert.equal(evidence.preview?.path, "index.html");
  assert.match(studio.artifacts.get(evidence.preview!.artifact!.uri)!.toString("utf8"), /Loading[\s\S]*Empty[\s\S]*Error[\s\S]*Success/);
  const [fact] = ex.skillEvidence!;
  assert.deepEqual([fact.skillId, fact.resolution.route, fact.staged.state, fact.staged.intactAfterRun, fact.verified.state], ["ui.design", "native", "staged", true, "passed"]);
  const task = readFileSync(join(workspace, ".devstudio", "TASK.md"), "utf8");
  assert.match(task, /## UI preview\nThe verified checkout should produce static HTML at index\.html\./);
  assert.match(task, /- ui\.design@1\.0\.0 is staged as a skill at \.claude\/skills\/ui-design\/SKILL\.md/);
});
