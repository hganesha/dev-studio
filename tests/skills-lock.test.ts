import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Fastify from "fastify";
import { checkedGit, ROOT } from "../packages/common/fsutil.ts";
import { digestOf, sha256 } from "../packages/common/canonical.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { approvedPlanDigest } from "../packages/planning-engine/supervisor.ts";
import { BRIEF_SAMPLES, renderDispatchBrief } from "../packages/prompts/index.ts";
import {
  BUNDLES_DIR, keepLockedBundles, loadBundle, loadBundles, lockDigestHolds, lockEntry, resolveSkill, snapshotFor,
} from "../packages/skills/index.ts";
import type { ExecutionAttempt, SkillBundle, SkillLockEntry } from "../packages/contracts/index.ts";

/**
 * B3.1–B3.3 (docs/workchunk-b-scope-and-skills.md): bundle contracts and validation, locks that leave old plans untouched,
 * resolution before launch, and the approver's binding policy.
 */
const SKILL = "fixture.skill-staging", NAME = "fixture-skill-staging";
const finished = (ex: ExecutionAttempt) => ["Succeeded", "Failed", "Cancelled"].includes(ex.state);

/** A scratch bundle root holding a copy of the fixture bundle, edited by `change`. */
function scratchBundle(change: (dir: string) => void, id = NAME) {
  const root = mkdtempSync(join(tmpdir(), "bundles-"));
  cpSync(join(BUNDLES_DIR, NAME), join(root, id), { recursive: true });
  change(join(root, id));
  return root;
}
const problemsOf = (root: string, id = NAME) => { try { loadBundle(id, root); return []; } catch (e: any) { return e.problems as string[]; } };

// ───────── B3.1 contracts: old plans keep their digests and briefs ─────────

test("locks for skills without a bundle are exactly what plans have always had, with the digests main produced", async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "legacy"), reconcile: false });
  // digests computed with main's registry loader before bundles existed (commit 8c784f1)
  const before: Record<string, string> = {
    "workflow.feature": "sha256:e7969dbaca88f0172feb4a6de667c86094ad1e083ddcca42daa87bf3609447c1",
    "workflow.bootstrap": "sha256:aae503d58895b0e9002a8a7c4a3d5792a62a3f285a69d4627ba5682922837a95",
    "workflow.fix": "sha256:062f741482c7b51baf88594a9962ee62775ac00b81868106637931a0c473ac1a",
    "workflow.review": "sha256:55aa3d14b578fb6e402466b964f45e73ee1c2f0c984c1b124e3792866e5aa4ac",
  };
  for (const [id, digest] of Object.entries(before)) {
    const skill = studio.registry.skill(id)!;
    assert.equal("bundle" in skill && skill.bundle !== undefined, false);
    const entry = lockEntry(skill);
    assert.equal(entry.digest, digest, `${id} keeps its digest`);
    assert.deepEqual(Object.keys(entry).filter(k => k === "bundleDigest" || k === "bindingPolicy"), [], `${id} gains no lock fields`);
    assert.ok(lockDigestHolds(entry));
  }
  // a plan made the old way ({ ...skill, digest }) and one made now are the same plan
  const [repo] = await studio.bootstrapFixtures(["node-service"]);
  const initiative = await studio.createInitiative("Legacy", "Fix greeting", [repo.id], "feature", { test: "npm test" });
  const plan = await studio.planInitiative(initiative.id);
  const old = structuredClone(plan);
  old.packages.forEach(wp => { wp.spec.skillLock = wp.spec.skillLock!.map(({ digest: _d, ...skill }) => ({ ...skill, digest: digestOf(skill) })); });
  assert.equal(approvedPlanDigest(plan), approvedPlanDigest(old));
  // the brief renderer appends nothing when there is no skills note
  for (const sample of Object.values(BRIEF_SAMPLES)) {
    assert.equal(renderDispatchBrief(sample, { harness: "claude", extraNote: "" }).text, renderDispatchBrief(sample, { harness: "claude" }).text);
  }
});

test("a bundled skill's lock pins the bundle digest and default policy outside the skill digest", async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "bundled-lock"), reconcile: false });
  const skill = studio.registry.skill(SKILL)!;
  const entry = lockEntry(skill);
  const { bundle } = loadBundle(NAME);
  assert.equal(entry.bundleDigest, bundle.bundleDigest);
  assert.equal(entry.bindingPolicy, "brief-fallback-allowed");
  assert.equal(entry.digest, digestOf(skill));
  assert.ok(lockDigestHolds({ ...entry, bindingPolicy: "native-required" }), "changing the policy does not break the skill digest");
  assert.ok(!lockDigestHolds({ ...entry, procedure: ["edited"] }));
});

// ───────── B3.2 bundles: loading, digests, validation ─────────

test("the fixture bundle loads with its files, bindings and a stable content digest", () => {
  const { bundle, snapshot } = loadBundle(NAME);
  assert.equal(bundle.skillId, SKILL);
  assert.equal(bundle.origin, "studio-authored");
  assert.equal(bundle.license, "Apache-2.0");
  assert.deepEqual(bundle.files.map(f => [f.path, f.role]), [["SKILL.md", "skill"], ["references/checklist.md", "reference"]]);
  assert.deepEqual(bundle.bindings.map(b => [b.integrationId, b.kind, b.stagedPath]), [
    ["claude.cli", "skill-file", `.claude/skills/${NAME}`], ["fixture.cli", "skill-file", `.claude/skills/${NAME}`],
    ["codex.app-server", "skill-file", `.agents/skills/${NAME}`], ["codex.exec", "skill-file", `.agents/skills/${NAME}`],
  ]);
  assert.deepEqual(bundle.proposedBehaviour, []);
  assert.equal(bundle.bundleDigest, digestOf(snapshot));
  assert.equal(loadBundle(NAME).bundle.bundleDigest, bundle.bundleDigest, "the digest is deterministic");
  // a changed byte or a changed binding is a different bundle
  const edited = scratchBundle(dir => writeFileSync(join(dir, "references/checklist.md"), "# Checklist\n\n- changed\n"));
  assert.notEqual(loadBundle(NAME, edited).bundle.bundleDigest, bundle.bundleDigest);
  const rebound = scratchBundle(dir => writeFileSync(join(dir, "bundle.yaml"), "skill: fixture.skill-staging\norigin: studio-authored\nsourceRevision: x\nlicense: MIT\nreferences: [references/checklist.md]\n"));
  assert.notEqual(loadBundle(NAME, rebound).bundle.bundleDigest, bundle.bundleDigest);
  assert.equal(loadBundles().problems.length, 0, "every checked-in bundle loads");
});

test("bundle validation: name, description, symlinks, undeclared files and unapproved scripts are refused", () => {
  assert.match(problemsOf(scratchBundle(dir => writeFileSync(join(dir, "SKILL.md"), "---\nname: other-name\ndescription: x\n---\n"))).join(), /name "other-name" must match the directory name/);
  assert.match(problemsOf(scratchBundle(dir => writeFileSync(join(dir, "SKILL.md"), "---\nname: fixture-skill-staging\n---\nbody\n"))).join(), /description is required/);
  assert.match(problemsOf(scratchBundle(dir => writeFileSync(join(dir, "SKILL.md"), "no frontmatter\n"))).join(), /no YAML frontmatter/);
  assert.match(problemsOf(scratchBundle(() => {}, "Bad_Name"), "Bad_Name").join(), /directory name must be lowercase/);
  assert.match(problemsOf(scratchBundle(dir => symlinkSync("/etc/hosts", join(dir, "references/hosts")))).join(), /references\/hosts is a symbolic link/);
  assert.match(problemsOf(scratchBundle(dir => writeFileSync(join(dir, "notes.md"), "x"))).join(), /notes\.md is not declared under references/);
  assert.match(problemsOf(scratchBundle(dir => rmSync(join(dir, "references/checklist.md")))).join(), /declared reference references\/checklist\.md is missing/);
  assert.match(problemsOf(scratchBundle(dir => { rmSync(join(dir, "bundle.yaml")); })).join(), /bundle\.yaml is missing/);
  // scripts: refused unless bundle.yaml approves their exact SHA-256
  const script = "#!/bin/sh\necho hi\n";
  assert.match(problemsOf(scratchBundle(dir => { mkdirSync(join(dir, "scripts")); writeFileSync(join(dir, "scripts/run.sh"), script); })).join(), /scripts\/run\.sh is a script that bundle\.yaml does not approve/);
  assert.match(problemsOf(scratchBundle(dir => { writeFileSync(join(dir, "references/tool"), "plain"); chmodSync(join(dir, "references/tool"), 0o755);
    writeFileSync(join(dir, "bundle.yaml"), "skill: fixture.skill-staging\norigin: studio-authored\nsourceRevision: x\nlicense: MIT\nreferences: [references/checklist.md, references/tool]\n"); })).join(),
  /references\/tool is a script that bundle\.yaml does not approve/, "an executable reference is a script");
  const approved = scratchBundle(dir => { mkdirSync(join(dir, "scripts")); writeFileSync(join(dir, "scripts/run.sh"), script);
    writeFileSync(join(dir, "bundle.yaml"), `skill: fixture.skill-staging\norigin: studio-authored\nsourceRevision: x\nlicense: MIT\nreferences: [references/checklist.md]\nscripts: [{ path: scripts/run.sh, sha256: ${sha256(script)} }]\n`); });
  assert.deepEqual(loadBundle(NAME, approved).bundle.files.find(f => f.path === "scripts/run.sh")?.role, "script");
  const wrongHash = scratchBundle(dir => { mkdirSync(join(dir, "scripts")); writeFileSync(join(dir, "scripts/run.sh"), script);
    writeFileSync(join(dir, "bundle.yaml"), `skill: fixture.skill-staging\norigin: studio-authored\nsourceRevision: x\nlicense: MIT\nreferences: [references/checklist.md]\nscripts: [{ path: scripts/run.sh, sha256: ${sha256("something else")} }]\n`); });
  assert.match(problemsOf(wrongHash).join(), /does not match its approved SHA-256/);
  // manifest fields
  assert.match(problemsOf(scratchBundle(dir => writeFileSync(join(dir, "bundle.yaml"), "skill: fixture.skill-staging\norigin: somewhere\nlicense: MIT\nreferences: [references/checklist.md]\nbindings: [{ harness: claude, integrationId: codex.exec, kind: skill-file }]\n"))).join(),
    /origin must be one of.*sourceRevision is required.*integrationId codex\.exec does not belong to claude/);
});

test("allowed-tools, hooks, model overrides, forks and dynamic commands are flagged as proposed behaviour and keep the bundle off native bindings", () => {
  const root = scratchBundle(dir => writeFileSync(join(dir, "SKILL.md"),
    "---\nname: fixture-skill-staging\ndescription: x\nallowed-tools: Bash(rm:*)\nhooks: { PreToolUse: [] }\nmodel: opus\ncontext: fork\n---\nRun !`git log -1` first.\n"));
  const { bundle } = loadBundle(NAME, root);
  assert.deepEqual(bundle.proposedBehaviour.map(p => p.field), ["allowed-tools", "hooks", "model", "fork", "dynamic-command"]);
  const entry: SkillLockEntry = { id: SKILL, version: "1.0.0", description: "", requires: [], procedure: [], digest: "d", bundleDigest: bundle.bundleDigest, bindingPolicy: "native-required" };
  const r = resolveSkill({ entry, bundle, harness: "claude", integrationId: "claude.cli" });
  assert.equal(r.route, "blocked");
  assert.equal(r.candidates.find(c => c.binding.integrationId === "claude.cli")?.outcome, "downgraded");
  assert.match(r.blockedReason!, /proposes allowed-tools, hooks, model, fork, dynamic-command, which execution policy has not accepted/);
});

// ───────── B3.3 resolution before launch ─────────

test("resolution records why each binding was chosen, unavailable or downgraded", () => {
  const { bundle } = loadBundle(NAME);
  const entry = (policy: SkillLockEntry["bindingPolicy"]): SkillLockEntry => ({ ...lockEntry({ id: SKILL, version: "1.0.0", description: "", requires: [], procedure: [] }), bundleDigest: bundle.bundleDigest, bindingPolicy: policy });
  const on = (harness: any, integrationId: string, policy: SkillLockEntry["bindingPolicy"] = "brief-fallback-allowed", runner?: any, b: SkillBundle | null = bundle, bundleProblem?: string) =>
    resolveSkill({ entry: entry(policy), bundle: b ?? undefined, bundleProblem, harness, integrationId, runner });

  const claude = on("claude", "claude.cli");
  assert.equal(claude.route, "native");
  assert.equal(claude.binding?.stagedPath, `.claude/skills/${NAME}`);
  assert.deepEqual(claude.candidates.map(c => [c.binding.integrationId, c.outcome]), [["claude.cli", "chosen"], ["fixture.cli", "unavailable"], ["codex.app-server", "unavailable"], ["codex.exec", "unavailable"]]);
  assert.match(claude.candidates[1].reason, /for fixture; this attempt runs claude/);

  const exec = on("codex", "codex.exec");
  assert.equal(exec.binding?.stagedPath, `.agents/skills/${NAME}`);
  assert.match(exec.candidates.find(c => c.binding.integrationId === "codex.app-server")!.reason, /needs codex\.app-server; this attempt uses codex\.exec/);

  const opencode = on("opencode", "opencode.cli");
  assert.equal(opencode.route, "task-brief");
  assert.equal(opencode.binding?.kind, "task-brief");
  assert.match(opencode.fallbackReason!, /claude\.cli skill-file: for claude; this attempt runs opencode/);

  const blocked = on("opencode", "opencode.cli", "native-required");
  assert.equal(blocked.route, "blocked");
  assert.match(blocked.blockedReason!, /^fixture\.skill-staging requires a native binding on opencode\.cli: /);

  const remote = on("claude", "claude.cli", "brief-fallback-allowed", { runnerId: "far", remote: true, runtime: "remote" });
  assert.equal(remote.route, "task-brief");
  assert.equal(remote.candidates[0].outcome, "downgraded");
  assert.match(remote.fallbackReason!, /runner far is remote; a staged skill cannot travel/);

  const missing = on("claude", "claude.cli", "native-required", undefined, null, "bundle changed after approval");
  assert.deepEqual([missing.route, missing.blockedReason], ["blocked", "fixture.skill-staging requires a native binding, but bundle changed after approval"]);
  const missingAllowed = on("claude", "claude.cli", "brief-fallback-allowed", undefined, null, "bundle changed after approval");
  assert.deepEqual([missingAllowed.route, missingAllowed.fallbackReason], ["task-brief", "bundle changed after approval"]);

  // an approved task-brief binding is a chosen route, not a fallback
  const withBrief: SkillBundle = { ...bundle, bindings: [...bundle.bindings, { harness: "pi", integrationId: "pi.cli", kind: "task-brief", invocation: "brief" }] };
  const pi = on("pi", "pi.cli", "brief-fallback-allowed", undefined, withBrief);
  assert.deepEqual([pi.route, pi.fallbackReason, pi.candidates.at(-1)?.outcome], ["task-brief", undefined, "chosen"]);
  assert.equal(on("pi", "pi.cli", "native-required", undefined, withBrief).route, "blocked", "a task-brief binding does not satisfy native-required");
});

test("approval keeps each locked bundle in the artifact store, so the approved content stages even after the registry changes", () => {
  const store = new ArtifactStore(mkdtempSync(join(tmpdir(), "cas-")));
  const entry = lockEntry({ id: SKILL, version: "1.0.0", description: "", requires: [], procedure: [], bundle: NAME });
  const wp = { metadata: { id: "WP-01" }, spec: { skillLock: [entry] } } as any;
  assert.deepEqual(keepLockedBundles([wp], store), []);
  const emptyRegistry = mkdtempSync(join(tmpdir(), "no-bundles-"));
  assert.equal(snapshotFor(entry.bundleDigest!, NAME, store, emptyRegistry).snapshot?.id, NAME, "served from the store by digest");
  const changed = scratchBundle(dir => writeFileSync(join(dir, "references/checklist.md"), "changed\n"));
  const fresh = new ArtifactStore(mkdtempSync(join(tmpdir(), "cas-")));
  assert.match(snapshotFor(entry.bundleDigest!, NAME, fresh, changed).problem!, /changed after approval/);
  assert.match(keepLockedBundles([wp], fresh, changed)[0], /^WP-01 fixture\.skill-staging: bundle fixture-skill-staging changed after approval/);
});

test("a native-required skill on an ineligible harness blocks before launch, with nothing provisioned", { timeout: 60_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "blocked"), reconcile: false });
  const source = join(DATA, "blocked-source");
  mkdirSync(source);
  await checkedGit(source, "init", "-q", "-b", "main");
  const repository = await studio.registerRepository(source);
  const initiative = await studio.createInitiative("Blocked", "Print ok", [repository.id], "bootstrap", { test: "test -f app.cjs" });
  const plan = await studio.planInitiative(initiative.id);
  const wp = plan.packages[0];
  wp.spec.execution.maxAttempts = 3;
  const skill = studio.registry.skill(SKILL)!;
  wp.spec.skills.push(skill.id);
  wp.spec.skillLock!.push({ ...lockEntry(skill), bindingPolicy: "native-required" });
  studio.approvePlan(plan.id);
  const ex = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "opencode" });
  await waitFor(() => finished(ex), 30_000, 20);
  assert.equal(ex.state, "Failed");
  assert.match(ex.error!, /^skill binding blocked: fixture\.skill-staging requires a native binding on opencode\.cli: /);
  assert.equal(ex.blocked?.reasons.length, 1);
  assert.equal(ex.environmentId, undefined, "no environment was compiled");
  assert.equal(ex.workspaceId, undefined, "no workspace was created");
  assert.equal(ex.skillEvidence![0].resolution.route, "blocked");
  assert.equal(ex.skillEvidence![0].invocation.requested, false);
  assert.equal(ex.skillEvidence![0].staged.state, "not-staged");
  const kinds = studio.ledger.query({ executionId: ex.executionId }).map(e => e.eventType);
  assert.ok(kinds.includes("skill.resolved"));
  assert.ok(!kinds.includes("agent.execution.started"), "the harness never launched");
  assert.equal(studio.store.state.packageStates[`${plan.id}/${wp.metadata.id}`]?.state ?? Object.values(studio.store.state.packageStates).find(s => s.planId === plan.id)?.state, "Blocked");
});

// ───────── B3.6 API: catalog and binding policy ─────────

const token = (name: string) => createHash("sha256").update(`skills ${name}`).digest("hex");
const as = (role: string) => ({ authorization: `Bearer ${token(role)}` });

test("the skill catalog lists bundles and bindings; an approver changes a binding policy only before approval", { timeout: 60_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "routes"), reconcile: false });
  const app = Fastify();
  installAccess(app, parseCredentials(["viewer", "operator", "approver"].map(role => ({ id: role, role, token: token(role) })), "https://studio.test"));
  await registerRoutes(app, studio);
  try {
    const catalog = (await app.inject({ url: "/api/skills", headers: as("viewer") })).json();
    const fixture = catalog.skills.find((s: any) => s.skill.id === SKILL);
    assert.equal(fixture.bundle.id, NAME);
    assert.equal(fixture.bundle.bundleDigest, loadBundle(NAME).bundle.bundleDigest);
    assert.equal(fixture.digest, digestOf(studio.registry.skill(SKILL)));
    assert.equal(catalog.skills.find((s: any) => s.skill.id === "workflow.feature").bundle, null);
    assert.deepEqual(catalog.problems, []);
    assert.equal(catalog.discovery["claude.cli"].root, ".claude/skills");
    const detail = (await app.inject({ url: `/api/skills/${SKILL}`, headers: as("viewer") })).json();
    assert.match(detail.skillMd, /^---\nname: fixture-skill-staging/);
    assert.equal((await app.inject({ url: "/api/skills/nope", headers: as("viewer") })).statusCode, 404);

    const [repo] = await studio.bootstrapFixtures(["node-service"]);
    const initiative = await studio.createInitiative("Policy", "Fix greeting", [repo.id], "feature", { test: "npm test" });
    const plan = await studio.planInitiative(initiative.id);
    const wp = plan.packages[0];
    wp.spec.skillLock!.push(lockEntry(studio.registry.skill(SKILL)!));
    const url = `/api/plans/${plan.id}/packages/${wp.metadata.id}/skills/${SKILL}/binding-policy`;
    const post = (role: string, policy: string) => app.inject({ method: "POST", url, headers: { ...as(role), origin: "https://studio.test" }, payload: { policy } });
    assert.equal((await post("viewer", "native-required")).statusCode, 403);
    assert.equal((await post("operator", "native-required")).statusCode, 403);
    assert.match((await post("approver", "sometimes")).json().error, /policy must be one of/);
    assert.deepEqual((await post("approver", "native-required")).json(), { skill: SKILL, bindingPolicy: "native-required" });
    assert.equal(wp.spec.skillLock!.find(e => e.id === SKILL)!.bindingPolicy, "native-required");
    const legacy = `/api/plans/${plan.id}/packages/${wp.metadata.id}/skills/workflow.feature/binding-policy`;
    assert.match((await app.inject({ method: "POST", url: legacy, headers: { ...as("approver"), origin: "https://studio.test" }, payload: { policy: "native-required" } })).json().error, /has no bundle/);
    studio.approvePlan(plan.id);
    const after = await post("approver", "brief-fallback-allowed");
    assert.equal(after.statusCode, 400);
    assert.match(after.json().error, /chosen before the plan is approved/);
    assert.equal(approvedPlanDigest(plan), plan.approvedDigest, "the approved digest covers the policy");
  } finally { await app.close(); }
});

test("bundle directories live under registries/skills/bundles", () => {
  assert.equal(BUNDLES_DIR, resolve(ROOT, "registries/skills/bundles"));
});
