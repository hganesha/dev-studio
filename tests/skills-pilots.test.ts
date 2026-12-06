import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { checkedGit } from "../packages/common/fsutil.ts";
import { digestOf } from "../packages/common/canonical.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { BUNDLES_DIR, loadBundle, loadBundles, lockDigestHolds, lockEntry, parseFrontmatter, resolveSkill, SKILL_DISCOVERY } from "../packages/skills/index.ts";
import { ComponentRegistry } from "../packages/environment-factory/component-registry.ts";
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

// ───────── wave 2 B4: database and browser-testing pilots ─────────

const WAVE2 = { "database.schema.design": "database-schema-design", "database.migration": "database-migration", "testing.browser": "testing-browser" } as const;
const FIRST_ROUTE = { "database.schema.design": ["opencode", "opencode.cli", ".opencode/skills"], "database.migration": ["opencode", "opencode.cli", ".opencode/skills"],
  "testing.browser": ["pi", "pi.cli", ".agents/skills"] } as const;
const SQLITE_MODULE = "node:sqlite"; // the fixture database; @types/node here predates its types
const HAS_SQLITE = await import(SQLITE_MODULE).then(() => true, () => false);
let registry: ComponentRegistry | undefined;
const skillOf = (id: string) => (registry ??= new ComponentRegistry(undefined, join(DATA, "registry"))).skill(id)!;

test("wave 2 pilots load, validate with no proposed behaviour, and bind a skill file only for their first native route and the fixture", () => {
  assert.deepEqual(loadBundles().problems, []);
  for (const [skillId, id] of Object.entries(WAVE2) as [keyof typeof WAVE2, string][]) {
    const { bundle } = loadBundle(id);
    assert.deepEqual([bundle.skillId, bundle.origin, bundle.license, bundle.bindingPolicy, bundle.sourceRevision],
      [skillId, "studio-authored", "Apache-2.0", "brief-fallback-allowed", "devstudio/wave2-b4"]);
    assert.deepEqual(bundle.proposedBehaviour, [], `${id} proposes no tools, hooks, model, fork or dynamic command`);
    const skillMd = readFileSync(join(BUNDLES_DIR, id, "SKILL.md"), "utf8");
    assert.deepEqual(Object.keys(parseFrontmatter(skillMd)!.data).sort(), ["description", "name"]);
    assert.match(bundle.description, /Use when /);
    assert.ok(skillMd.split("\n").length < 150, `${id} SKILL.md stays concise`);
    const [harness, integrationId, root] = FIRST_ROUTE[skillId];
    assert.deepEqual(bundle.bindings.filter(b => b.kind === "skill-file").map(b => [b.harness, b.integrationId, b.stagedPath]),
      [[harness, integrationId, `${root}/${id}`], ["fixture", "fixture.cli", `.claude/skills/${id}`]]);
    assert.deepEqual(bundle.bindings.filter(b => b.kind === "task-brief").map(b => b.integrationId).sort(),
      ["claude.cli", "codex.app-server", "codex.exec", "opencode.cli", "pi.cli"].filter(x => x !== integrationId));
    // registered under its catalog ID, with the bundle, a procedure and the existing verifier that accepts it
    const skill = skillOf(skillId);
    assert.equal(skill.bundle, id);
    assert.equal(skill.procedure.length, 3);
    assert.equal(skill.verifier, skillId === "database.migration" ? "rehearsal@1" : "tests_pass");
    const lock = lockEntry(skill);
    assert.equal(lock.bundleDigest, bundle.bundleDigest);
    assert.ok(lockDigestHolds(lock));
  }
  assert.deepEqual(loadBundle("database-migration").bundle.files.map(f => f.path), ["SKILL.md", "references/rehearsal.md"]);
  // the existing IDs keep their requirements; only their content (and so their version) changed
  assert.deepEqual(skillOf("database.migration").requires.map(r => r.capability), ["database.postgresql"]);
  assert.deepEqual(skillOf("testing.browser").requires.map(r => r.capability), ["testing.playwright"]);
  assert.deepEqual(skillOf("database.schema.design").requires, []);
});

test("OpenCode and Pi discovery rows name their confirmed roots and sources, and gate native loading on the harness version", () => {
  assert.equal(SKILL_DISCOVERY["opencode.cli"]!.root, ".opencode/skills");
  assert.equal(SKILL_DISCOVERY["pi.cli"]!.root, ".agents/skills");
  for (const row of [SKILL_DISCOVERY["opencode.cli"]!, SKILL_DISCOVERY["pi.cli"]!]) {
    assert.ok(row.sources!.length >= 2 && row.sources!.every(s => s.startsWith("https://")), "each row records where it was confirmed");
    assert.equal(row.observation, "none", "a load is not observable on these integrations yet");
  }
  const cases = [
    ["database.schema.design", "opencode", "opencode.cli", "1.0.100", "1.19.6"], ["database.migration", "opencode", "opencode.cli", "1.0.218", "1.0.219"],
    ["testing.browser", "pi", "pi.cli", "0.10.0", "0.82.1"],
  ] as const;
  const local = { runnerId: "local", remote: false, runtime: "native" };
  for (const [skillId, harness, integrationId, old, current] of cases) {
    const { bundle } = loadBundle(WAVE2[skillId]);
    const entry = lockEntry(skillOf(skillId));
    // today's seeds predate the discovery paths: the procedure runs from the brief, with the reason recorded
    const seeded = resolveSkill({ entry, bundle, harness, integrationId, runner: local, harnessVersion: old });
    assert.deepEqual([seeded.route, seeded.binding?.kind], ["task-brief", "task-brief"]);
    assert.match(seeded.fallbackReason!, new RegExp(`${harness} ${old.replaceAll(".", "\\.")} predates skill discovery`));
    assert.equal(seeded.candidates.find(c => c.binding.kind === "skill-file" && c.binding.integrationId === integrationId)?.outcome, "downgraded");
    assert.match(resolveSkill({ entry, bundle, harness, integrationId, runner: local }).fallbackReason!, /version is not known/);
    assert.equal(resolveSkill({ entry: { ...entry, bindingPolicy: "native-required" }, bundle, harness, integrationId, harnessVersion: old }).route, "blocked");
    // an upgraded seed stages natively in the harness's own discovery root
    const upgraded = resolveSkill({ entry, bundle, harness, integrationId, runner: local, harnessVersion: current });
    assert.deepEqual([upgraded.route, upgraded.binding?.stagedPath], ["native", `${SKILL_DISCOVERY[integrationId]!.root}/${WAVE2[skillId]}`]);
    // a remote runner still cannot carry a staged skill
    assert.equal(resolveSkill({ entry, bundle, harness, integrationId, runner: { ...local, remote: true }, harnessVersion: current }).route, "task-brief");
  }
  // the wave 1 pilots keep their approved task-brief bindings on OpenCode and Pi, whatever the version
  const r = resolveSkill({ entry: lockEntry(skillOf("review.code")), bundle: loadBundle("review-code").bundle, harness: "opencode", integrationId: "opencode.cli", harnessVersion: "1.19.6" });
  assert.deepEqual([r.route, r.binding?.kind, r.fallbackReason], ["task-brief", "task-brief", undefined]);
});

/** A small SQLite database (node:sqlite, no external service) that the rehearsal seeds, probes, migrates and recovers. */
const MIGRATION_SOURCE = {
  "db/schema.sql": "CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL);\n",
  "db/fixtures.json": JSON.stringify([[1, "Ada", "Ada@Example.test"], [2, "Grace", " grace@example.test"], [3, "Linus", "linus@example.test"]]) + "\n",
  "db/open.mjs": "import { DatabaseSync } from 'node:sqlite';\nimport { mkdirSync } from 'node:fs';\nmkdirSync('.devstudio', { recursive: true });\nexport const open = () => new DatabaseSync('.devstudio/app.db');\n",
  "db/seed.mjs": "import { readFileSync, rmSync } from 'node:fs';\nimport { open } from './open.mjs';\nrmSync('.devstudio/app.db', { force: true });\nconst db = open();\n" +
    "db.exec(readFileSync('db/schema.sql', 'utf8'));\nconst insert = db.prepare('INSERT INTO customers (id, name, email) VALUES (?, ?, ?)');\n" +
    "for (const row of JSON.parse(readFileSync('db/fixtures.json', 'utf8'))) insert.run(...row);\n",
  // prints the normalized records; "original" and "migrated" also check which shape is in place
  "db/probe.mjs": "import { open } from './open.mjs';\nconst db = open();\nconst columns = db.prepare('PRAGMA table_info(customers)').all().map(c => c.name);\n" +
    "const indexes = db.prepare('PRAGMA index_list(customers)').all().map(i => i.name);\n" +
    "const migrated = columns.includes('email_normalized') && indexes.includes('customers_email_normalized');\n" +
    "if (process.argv[2] === 'original' && (columns.includes('email_normalized') || indexes.length)) { console.error('the migrated shape is still present'); process.exit(1); }\n" +
    "if (process.argv[2] === 'migrated' && !migrated) { console.error('the migration is not applied'); process.exit(1); }\n" +
    "console.log(JSON.stringify(db.prepare('SELECT id, name, email FROM customers ORDER BY id').all().map(r => ({ ...r }))));\n",
  "db/migrate.mjs": "import { readFileSync } from 'node:fs';\nimport { open } from './open.mjs';\nopen().exec(readFileSync('db/migrations/002_email_normalized.up.sql', 'utf8'));\n",
  "db/rollback.mjs": "import { readFileSync } from 'node:fs';\nimport { open } from './open.mjs';\nopen().exec(readFileSync('db/migrations/002_email_normalized.down.sql', 'utf8'));\n",
};
const UP = "ALTER TABLE customers ADD COLUMN email_normalized TEXT;\nUPDATE customers SET email_normalized = lower(trim(email));\nCREATE UNIQUE INDEX customers_email_normalized ON customers (email_normalized);\n";
const DOWN = "DROP INDEX customers_email_normalized;\nALTER TABLE customers DROP COLUMN email_normalized;\n";
// the schema-design invariant the step adds: one customer per normalized email, enforced by the engine
const INVARIANTS = "import { DatabaseSync } from 'node:sqlite';\nimport { readFileSync } from 'node:fs';\nconst db = new DatabaseSync(':memory:');\n" +
  "db.exec(readFileSync('db/schema.sql', 'utf8'));\ndb.exec(readFileSync('db/migrations/002_email_normalized.up.sql', 'utf8'));\n" +
  "db.prepare(\"INSERT INTO customers (id, name, email, email_normalized) VALUES (1, 'A', 'A@x.test', 'a@x.test')\").run();\n" +
  "let refused = false;\ntry { db.prepare(\"INSERT INTO customers (id, name, email, email_normalized) VALUES (2, 'B', ' a@x.test', 'a@x.test')\").run(); } catch { refused = true; }\n" +
  "if (!refused) { console.error('a duplicate normalized email was accepted'); process.exit(1); }\nconsole.log('invariants hold');\n";
const MIGRATION_CHECKS = { prepare: "node db/seed.mjs", sourceProbe: "node db/probe.mjs original", probe: "node db/migrate.mjs",
  targetProbe: "node db/probe.mjs migrated", recover: "node db/rollback.mjs", test: "node db/invariants.test.mjs" };

async function migrationRun(studio: Studio, name: string, down: string) {
  const repo = await repository(studio, name, MIGRATION_SOURCE);
  // the repository's skill profile: schema design, then the migration (catalog §3, database profile)
  studio.scope.writeScope("repository", repo.id, { revision: 0, set: { skillProfile: ["database.schema.design", "database.migration"] } }, "tester");
  const plan = await studio.planInitiative((await studio.createInitiative("Normalize emails", "Add a unique normalized email to customers", [repo.id], "migration", MIGRATION_CHECKS)).id);
  const [wp] = plan.packages;
  assert.deepEqual(wp.spec.skills, ["workflow.migration", "database.schema.design", "database.migration"]);
  assert.deepEqual(wp.spec.profileSkills!.map(o => [o.skill, o.source]), [["database.schema.design", "repository"], ["database.migration", "repository"]]);
  // database.migration requires database.postgresql, a Docker service this suite does not provide. Its lock (and so its
  // staging, brief and evidence) stays; only the environment requirement is left out here, as the ui.design test does.
  wp.spec.skills = wp.spec.skills.filter(id => id !== "database.migration");
  wp.spec.execution.maxAttempts = 1;
  wp.spec.execution.fixture = { stepDelayMs: 5, edits: [
    { path: "db/migrations/002_email_normalized.up.sql", content: UP }, { path: "db/migrations/002_email_normalized.down.sql", content: down },
    { path: "db/invariants.test.mjs", content: INVARIANTS }] };
  const ex = await run(studio, plan.id, wp);
  return { ex, wp, workspace: join(studio.dataDir, "workspaces", ex.workspaceId!) };
}

test("the database pilots stage on the fixture, and a migration that applies and rolls back on a fixture database passes rehearsal@1", { timeout: 180_000, skip: !HAS_SQLITE && "node:sqlite is not available" }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "migration"), reconcile: false });
  const { ex, wp, workspace } = await migrationRun(studio, "migration-source", DOWN);
  assert.equal(ex.state, "Succeeded", ex.error);
  const evidence = studio.artifacts.getJson<ExecutionEvidence>(ex.evidenceRef!)!;
  const rehearsal = evidence.acceptanceValidation.checks.find(c => c.name === "rehearsal@1")!;
  assert.deepEqual([rehearsal.passed, rehearsal.detail], [true, "3 normalized records reconciled and recovered"]);
  assert.equal(evidence.acceptanceValidation.checks.find(c => c.name === "tests_pass")!.passed, true);
  for (const id of ["database-schema-design", "database-migration"]) {
    assert.equal(readFileSync(join(workspace, ".claude/skills", id, "SKILL.md"), "utf8"), readFileSync(join(BUNDLES_DIR, id, "SKILL.md"), "utf8"));
  }
  const cs = studio.store.state.changeSets[ex.changeSetId!];
  assert.deepEqual(cs.changedFiles.slice().sort(), ["db/invariants.test.mjs", "db/migrations/002_email_normalized.down.sql", "db/migrations/002_email_normalized.up.sql"]);
  assert.doesNotMatch(studio.artifacts.get(cs.diffRef)!.toString("utf8"), /\.claude/);
  const facts = Object.fromEntries(ex.skillEvidence!.map(e => [e.skillId, e]));
  assert.deepEqual(Object.keys(facts), ["database.schema.design", "database.migration"]);
  const m = facts["database.migration"];
  assert.deepEqual([m.resolution.route, m.staged.state, m.staged.intactAfterRun, m.verified.state, m.verified.verifier], ["native", "staged", true, "passed", "rehearsal@1"]);
  assert.deepEqual([facts["database.schema.design"].verified.state, facts["database.schema.design"].verified.verifier], ["passed", "tests_pass"]);
  assert.equal(m.bundleDigest, wp.spec.skillLock!.find(e => e.id === "database.migration")!.bundleDigest);
  const task = readFileSync(join(workspace, ".devstudio", "TASK.md"), "utf8");
  assert.match(task, /workflow\.migration@1\.0\.0[\s\S]*database\.schema\.design@1\.0\.0[\s\S]*database\.migration@1\.1\.0/);
  assert.match(task, /- database\.migration@1\.1\.0 is staged as a skill at \.claude\/skills\/database-migration\/SKILL\.md/);
});

test("a recovery that leaves the migrated shape behind fails rehearsal@1, and the migration skill records the failure", { timeout: 180_000, skip: !HAS_SQLITE && "node:sqlite is not available" }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "migration-bad"), reconcile: false });
  const { ex } = await migrationRun(studio, "migration-bad-source", "DROP INDEX customers_email_normalized;\n");
  assert.equal(ex.state, "Failed");
  const rehearsal = studio.artifacts.getJson<ExecutionEvidence>(ex.evidenceRef!)!.acceptanceValidation.checks.find(c => c.name === "rehearsal@1")!;
  assert.deepEqual([rehearsal.passed, rehearsal.detail], [false, "one or more rehearsal phases failed"]);
  const migration = ex.skillEvidence!.find(e => e.skillId === "database.migration")!;
  assert.deepEqual([migration.verified.state, migration.verified.verifier], ["failed", "rehearsal@1"]);
});

/** A repository-owned journey check standing in for the Playwright suite: no browser runs in this test suite. */
const JOURNEY_TEST = "import { readFileSync } from 'node:fs';\nconst html = readFileSync('app/index.html', 'utf8');\n" +
  "const steps = [[/<label for=\"email\">Email<\\/label>/, 'the email field has a label'], [/<button type=\"submit\">Sign up<\\/button>/, 'the Sign up button is there'],\n" +
  "  [/role=\"status\">You are signed up</, 'success is announced']];\n" +
  "for (const [pattern, step] of steps) if (!pattern.test(html)) { console.error('journey failed: ' + step); process.exit(1); }\nconsole.log('sign-up journey passed');\n";
const PAGE = (button: string) => `<form><label for="email">Email</label><input id="email" type="email"><button type="submit">${button}</button></form><p role="status">You are signed up</p>\n`;

async function browserRun(studio: Studio, name: string, button: string) {
  const repo = await repository(studio, name, { "app/index.html": "<main></main>\n", "README.md": "# app\n" });
  const project = studio.scope.readScope("project", "default");
  if (!project.defaults.skillProfile) studio.scope.writeScope("project", "default", { revision: project.revision, set: { skillProfile: ["testing.browser"] } }, "tester");
  const plan = await studio.planInitiative((await studio.createInitiative("Sign-up journey", "Test the sign-up journey in the browser", [repo.id], "feature", { test: "node tests/journey.test.mjs" })).id);
  const [wp] = plan.packages;
  assert.deepEqual([wp.spec.skills, wp.spec.profileSkills!.map(o => [o.skill, o.source, o.sourceId])], [["workflow.feature", "testing.browser"], [["testing.browser", "project", "default"]]]);
  // testing.browser requires testing.playwright, which this suite's runner does not have; the lock stays, as above
  wp.spec.skills = ["workflow.feature"];
  wp.spec.execution.maxAttempts = 1;
  wp.spec.execution.fixture = { stepDelayMs: 5, edits: [{ path: "app/index.html", content: PAGE(button) }, { path: "tests/journey.test.mjs", content: JOURNEY_TEST }] };
  return run(studio, plan.id, wp);
}

test("testing-browser stages on the fixture; the journey check passes on the change and a deliberate UI regression fails it", { timeout: 180_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "browser"), reconcile: false });
  const good = await browserRun(studio, "browser-source", "Sign up");
  assert.equal(good.state, "Succeeded", good.error);
  const workspace = join(studio.dataDir, "workspaces", good.workspaceId!);
  assert.equal(readFileSync(join(workspace, ".claude/skills/testing-browser/SKILL.md"), "utf8"), readFileSync(join(BUNDLES_DIR, "testing-browser", "SKILL.md"), "utf8"));
  const [fact] = good.skillEvidence!;
  assert.deepEqual([fact.skillId, fact.resolution.route, fact.staged.state, fact.verified.state, fact.verified.verifier], ["testing.browser", "native", "staged", "passed", "tests_pass"]);
  assert.deepEqual(studio.store.state.changeSets[good.changeSetId!].changedFiles.slice().sort(), ["app/index.html", "tests/journey.test.mjs"]);

  const regressed = await browserRun(studio, "browser-regressed", "Continue");
  assert.equal(regressed.state, "Failed");
  const check = studio.artifacts.getJson<ExecutionEvidence>(regressed.evidenceRef!)!.acceptanceValidation.checks.find(c => c.name === "tests_pass")!;
  assert.equal(check.passed, false);
  assert.deepEqual([regressed.skillEvidence![0].verified.state, regressed.skillEvidence![0].verified.verifier], ["failed", "tests_pass"]);
});
