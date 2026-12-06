import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkedGit } from "../packages/common/fsutil.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { claudeAdapter } from "../adapters/harness-claude/index.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { integrationFor, lockEntry, SkillAttempt, unlockStaged } from "../packages/skills/index.ts";
import { skillRouteWords, skillFactWords } from "../apps/studio-web/src/skillWords.ts";
import type { AgentEvent, ExecutionAttempt, ExecutionEvidence, WorkPackage } from "../packages/contracts/index.ts";

/**
 * B3.4 and B3.5 (docs/workchunk-b-scope-and-skills.md): an approved bundle is staged from its digest into the harness
 * discovery path, stays out of the diff, the scope check and the delivery commit, and the attempt records four separate
 * facts about it. An allowed fallback is labelled; a Claude load counts as observed only from a tool event on the staged path.
 */
type Studio = Awaited<ReturnType<typeof createPlatform>>;
const finished = (ex: ExecutionAttempt) => ["Succeeded", "Failed", "Cancelled"].includes(ex.state);
const SKILL = "fixture.skill-staging", NAME = "fixture-skill-staging", STAGED = `.claude/skills/${NAME}`;

/** A Git repository with the given committed files, registered, planned as a feature and locked to the fixture skill. */
async function plannedWithSkill(studio: Studio, name: string, files: Record<string, string> = {}) {
  const source = join(DATA, name);
  mkdirSync(source);
  await checkedGit(source, "init", "-q", "-b", "main");
  for (const [path, content] of Object.entries({ "README.md": "# fixture\n", ...files })) {
    mkdirSync(join(source, path, ".."), { recursive: true });
    writeFileSync(join(source, path), content);
  }
  await checkedGit(source, "add", "-A");
  await checkedGit(source, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  const repository = await studio.registerRepository(source);
  const initiative = await studio.createInitiative("Skill staging", "Add app.cjs", [repository.id], "feature", { test: "test -f app.cjs" });
  const plan = await studio.planInitiative(initiative.id);
  const wp = plan.packages[0];
  wp.spec.scope = { writable: ["app.cjs"], protected: [] };
  wp.spec.execution.maxAttempts = 1;
  wp.spec.execution.fixture = { stepDelayMs: 10, edits: [{ path: "app.cjs", content: "console.log('ok');\n" }] };
  const skill = studio.registry.skill(SKILL)!;
  wp.spec.skills.push(skill.id);
  wp.spec.skillLock!.push(lockEntry(skill));
  return { plan, wp };
}

async function run(studio: Studio, planId: string, wp: WorkPackage) {
  studio.approvePlan(planId);
  const ex = await studio.engine.dispatch(planId, wp.metadata.id, { harness: "fixture" });
  await waitFor(() => finished(ex), 60_000, 20);
  return ex;
}

test("a fixture run stages the bundle read-only, keeps it out of the diff and delivery, and records all four facts", { timeout: 120_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "staging"), reconcile: false });
  const { plan, wp } = await plannedWithSkill(studio, "staging-source");
  const lock = wp.spec.skillLock!.find(e => e.id === SKILL)!;
  const ex = await run(studio, plan.id, wp);
  assert.equal(ex.state, "Succeeded", ex.error);

  // the staged copy: in the discovery path, from the approved digest, read-only
  const workspace = join(studio.dataDir, "workspaces", ex.workspaceId!);
  const skillMd = join(workspace, STAGED, "SKILL.md");
  assert.equal(readFileSync(skillMd, "utf8"), readFileSync(join(import.meta.dirname, "..", "registries/skills/bundles", NAME, "SKILL.md"), "utf8"));
  assert.ok(existsSync(join(workspace, STAGED, "references/checklist.md")));
  assert.ok(!existsSync(join(workspace, STAGED, "bundle.yaml")), "the manifest is not staged");
  assert.equal(statSync(skillMd).mode & 0o222, 0, "staged files are read-only");
  assert.equal(statSync(join(workspace, STAGED)).mode & 0o222, 0, "the staged directory is read-only");

  // out of the change: diff, changed files, scope checks and the delivery commit
  const cs = studio.store.state.changeSets[ex.changeSetId!];
  assert.deepEqual(cs.changedFiles, ["app.cjs"]);
  assert.doesNotMatch(studio.artifacts.get(cs.diffRef)!.toString("utf8"), /\.claude/);
  assert.doesNotMatch(await checkedGit(workspace, "ls-tree", "-r", "--name-only", cs.commit!), /\.claude/);
  const evidence = studio.artifacts.getJson<ExecutionEvidence>(ex.evidenceRef!)!;
  assert.deepEqual(evidence.scopeValidation.checks.map(c => c.name), ["app.cjs"]);

  // four facts
  const [fact] = ex.skillEvidence!;
  assert.equal(ex.skillEvidence!.length, 1, "only the bundled skill has evidence; the workflow skill runs as before");
  assert.equal(fact.skillId, SKILL);
  assert.equal(fact.bundleDigest, lock.bundleDigest);
  assert.equal(fact.integrationId, "fixture.cli");
  assert.equal(fact.resolution.route, "native");
  assert.equal(fact.resolution.binding?.kind, "skill-file");
  assert.equal(fact.resolution.fallbackReason, undefined);
  assert.deepEqual(fact.staged, { state: "staged", path: STAGED, digest: lock.bundleDigest, readOnly: true, intactAfterRun: true, detail: fact.staged.detail });
  assert.equal(fact.advertised.state, "not-observable");
  assert.equal(fact.invocation.requested, true);
  assert.equal(fact.invocation.observed, "not-observable");
  assert.match(fact.invocation.detail, /not observable on this integration \(fixture\.cli\)/);
  assert.equal(fact.verified.state, "passed");

  // the brief names the staged skill; the bundle snapshot is in the artifact store under its digest
  const task = readFileSync(join(workspace, ".devstudio", "TASK.md"), "utf8");
  assert.match(task, new RegExp(`## Skills\\n- ${SKILL.replace(".", "\\.")}@1\\.0\\.0 is staged as a skill at ${STAGED}/SKILL\\.md`));
  assert.ok(studio.artifacts.get(lock.bundleDigest!), "the approved snapshot is kept under its digest");
  const kinds = studio.ledger.query({ executionId: ex.executionId }).map(e => e.eventType);
  assert.ok(kinds.includes("skill.resolved") && kinds.includes("skill.staged"));

  // the agent force-adds and commits a change to the staged skill: the change set still leaves it out
  unlockStaged(workspace, STAGED);
  writeFileSync(skillMd, "tampered\n");
  writeFileSync(join(workspace, "app.cjs"), "console.log('again');\n");
  await checkedGit(workspace, "add", "-f", "--", STAGED, "app.cjs");
  await checkedGit(workspace, "-c", "user.name=agent", "-c", "user.email=a@a", "commit", "-q", "-m", "agent commit");
  const again = await studio.workspaces.captureChanges({ path: workspace, workspaceId: ex.workspaceId }, cs.baseline, "retry");
  assert.deepEqual(again.files, ["app.cjs"]);
  assert.doesNotMatch(again.diff, /\.claude/);
  assert.doesNotMatch(await checkedGit(workspace, "ls-tree", "-r", "--name-only", again.commit!), /\.claude/);

  // read-only staged directories do not stop cleanup
  chmodSync(join(workspace, STAGED), 0o555);
  assert.equal(await studio.workspaces.cleanup(ex.workspaceId!), true);
  assert.ok(!existsSync(workspace));
});

test("an allowed fallback runs from the task brief and says so in the brief, the evidence, and the Run and Review words", { timeout: 120_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "fallback"), reconcile: false });
  // the repository already has a skill directory of that name: staging would collide, so the skill falls back
  const { plan, wp } = await plannedWithSkill(studio, "fallback-source", { [`${STAGED}/SKILL.md`]: "---\nname: fixture-skill-staging\ndescription: theirs\n---\n" });
  const ex = await run(studio, plan.id, wp);
  assert.equal(ex.state, "Succeeded", ex.error);
  const [fact] = ex.skillEvidence!;
  assert.equal(fact.resolution.route, "task-brief");
  assert.match(fact.resolution.fallbackReason!, /name collision: \.claude\/skills\/fixture-skill-staging already exists/);
  assert.equal(fact.resolution.candidates.find(c => c.binding.integrationId === "fixture.cli")?.outcome, "downgraded");
  assert.equal(fact.staged.state, "not-staged");
  assert.equal(fact.invocation.requestedVia, "approved procedure in the task brief");
  assert.equal(fact.verified.state, "passed");
  const workspace = join(studio.dataDir, "workspaces", ex.workspaceId!);
  assert.equal(readFileSync(join(workspace, STAGED, "SKILL.md"), "utf8").includes("theirs"), true, "the repository's own file is untouched");
  const task = readFileSync(join(workspace, ".devstudio", "TASK.md"), "utf8");
  assert.match(task, /- fixture\.skill-staging@1\.0\.0: no native skill binding is available here \(fallback: staging failed: name collision/);

  // Run and Review read the same words
  assert.match(skillRouteWords(fact), /^Task brief fallback: staging failed: name collision/);
  assert.deepEqual(skillFactWords(fact).map(f => f.label), ["Staged", "Advertised", "Invocation", "Verified"]);
  assert.match(skillFactWords(fact)[0].text, /^Not staged/);
});

test("on claude.cli a load counts as observed only from a normalized Read event on the staged SKILL.md", async () => {
  const root = mkdtempSync(join(tmpdir(), "skills-claude-"));
  const store = new ArtifactStore(join(root, "..", `${root.split("/").at(-1)}-cas`));
  const skill = (await createPlatform({ dataDir: join(DATA, "observe"), reconcile: false })).registry.skill(SKILL)!;
  const wp = { spec: { skillLock: [lockEntry(skill)] } } as unknown as WorkPackage;
  const normalize = (claudeAdapter() as any).cfg.normalize as (line: string) => AgentEvent[];
  const toolUse = (name: string, input: object) => normalize(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } }));

  const attempt = () => {
    const a = SkillAttempt.for(wp, "claude", integrationFor("claude"), store)!;
    assert.deepEqual(a.resolve({ runnerId: "local", remote: false, runtime: "native" }), []);
    return a;
  };
  // a Read of the staged SKILL.md
  const dir = mkdtempSync(join(root, "a-"));
  const a = attempt();
  assert.deepEqual(a.stage(dir, "native").staged, [STAGED]);
  const seen = a.observer([dir]);
  for (const e of [...toolUse("Read", { file_path: join("/home/someone", STAGED, "SKILL.md") }), ...toolUse("Read", { file_path: join(dir, STAGED, "SKILL.md") })]) seen.see(e);
  a.afterRun(dir, seen);
  const [fact] = a.evidence();
  assert.equal(fact.invocation.observed, "observed");
  assert.match(fact.invocation.proof!, new RegExp(`Read tool event at .* on ${join(dir, STAGED, "SKILL.md").replaceAll("/", "\\/")}`));
  assert.match(fact.advertised.detail, /not observable on this integration \(claude\.cli\)/);
  assert.equal(fact.staged.intactAfterRun, true);

  // a Skill tool call names the skill but not the path: recorded, not counted
  const dir2 = mkdtempSync(join(root, "b-"));
  const b = attempt();
  b.stage(dir2, "native");
  const seen2 = b.observer([dir2]);
  for (const e of toolUse("Skill", { skill: NAME })) seen2.see(e);
  b.afterRun(dir2, seen2);
  assert.equal(b.evidence()[0].invocation.observed, "not-observed");
  assert.match(b.evidence()[0].invocation.detail, /Skill tool called with "fixture-skill-staging".*does not show which path/);

  // a staged copy changed during the run is reported
  const dir3 = mkdtempSync(join(root, "c-"));
  const c = attempt();
  c.stage(dir3, "native");
  unlockStaged(dir3, STAGED);
  writeFileSync(join(dir3, STAGED, "extra.md"), "planted\n");
  c.afterRun(dir3, c.observer([dir3]));
  assert.equal(c.evidence()[0].staged.intactAfterRun, false);
});

test("Codex integrations stage into .agents/skills; other harnesses use the task brief", async () => {
  const root = mkdtempSync(join(tmpdir(), "skills-codex-"));
  const store = new ArtifactStore(join(root, "cas"));
  const skill = (await createPlatform({ dataDir: join(DATA, "codex"), reconcile: false })).registry.skill(SKILL)!;
  const wp = { spec: { skillLock: [lockEntry(skill)] } } as unknown as WorkPackage;
  assert.equal(integrationFor("codex", "codex.app-server"), "codex.app-server");
  assert.equal(integrationFor("codex", "codex.exec"), "codex.exec");
  assert.equal(integrationFor("codex", null), "codex.exec");
  assert.equal(integrationFor("claude", "fixture.cli"), "claude.cli", "an active integration of another harness is ignored");
  for (const integration of ["codex.app-server", "codex.exec"] as const) {
    const a = SkillAttempt.for(wp, "codex", integration, store)!;
    a.resolve();
    const dir = mkdtempSync(join(root, "ws-"));
    assert.deepEqual(a.stage(dir, "native").staged, [`.agents/skills/${NAME}`]);
    assert.ok(existsSync(join(dir, ".agents/skills", NAME, "SKILL.md")));
    a.afterRun(dir, a.observer([dir]));
    assert.equal(a.evidence()[0].invocation.observed, "not-observable");
  }
  const pi = SkillAttempt.for(wp, "pi", integrationFor("pi"), store)!;
  pi.resolve();
  const dir = mkdtempSync(join(root, "pi-"));
  assert.deepEqual(pi.stage(dir, "native").staged, []);
  assert.equal(pi.evidence()[0].resolution.route, "task-brief");
  assert.match(pi.evidence()[0].resolution.fallbackReason!, /claude\.cli skill-file: for claude; this attempt runs pi/);
  assert.match(pi.note(), /no native skill binding is available here/);
});

test("a negotiated integration that does not discover the staged copy falls back to the brief, or blocks a native-required skill; one that does keeps it (wave 1 merge)", async () => {
  const root = mkdtempSync(join(tmpdir(), "skills-retarget-"));
  const store = new ArtifactStore(join(root, "cas"));
  const skill = (await createPlatform({ dataDir: join(DATA, "retarget"), reconcile: false })).registry.skill(SKILL)!;
  const wp = { spec: { skillLock: [{ ...lockEntry(skill), bindingPolicy: "brief-fallback-allowed" }] } } as unknown as WorkPackage;

  const codex = SkillAttempt.for(wp, "codex", "codex.exec", store)!;
  codex.resolve();
  codex.stage(mkdtempSync(join(root, "ws-")), "native");
  assert.deepEqual(codex.retarget("codex.app-server"), [], "both Codex integrations discover .agents/skills");
  assert.equal(codex.integrationId, "codex.app-server");
  assert.equal(codex.evidence()[0].integrationId, "codex.app-server");
  assert.equal(codex.evidence()[0].resolution.route, "native");

  // the brief is allowed: the skill falls back to the approved procedure the brief carries, and says why
  const claude = SkillAttempt.for(wp, "claude", "claude.cli", store)!;
  claude.resolve();
  claude.stage(mkdtempSync(join(root, "ws-")), "native");
  assert.deepEqual(claude.retarget("claude.agent-sdk"), []);
  const fallback = claude.evidence()[0];
  assert.equal(fallback.resolution.route, "task-brief");
  assert.equal(fallback.resolution.binding?.integrationId, "claude.agent-sdk");
  assert.match(fallback.resolution.fallbackReason!, /negotiated claude\.agent-sdk, which does not discover skills staged for claude\.cli/);
  assert.equal(fallback.invocation.requestedVia, "approved procedure in the task brief");

  // native is required: the step is blocked before the harness starts
  const required = { spec: { skillLock: [{ ...lockEntry(skill), bindingPolicy: "native-required" }] } } as unknown as WorkPackage;
  const strict = SkillAttempt.for(required, "claude", "claude.cli", store)!;
  strict.resolve();
  strict.stage(mkdtempSync(join(root, "ws-")), "native");
  const blocked = strict.retarget("claude.agent-sdk");
  assert.equal(blocked.length, 1);
  assert.match(blocked[0], /resolved for claude\.cli, but the runner negotiated claude\.agent-sdk/);
  assert.equal(strict.evidence()[0].resolution.route, "blocked");
});
