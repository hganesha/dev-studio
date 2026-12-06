import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";
import { checkedGit } from "../packages/common/fsutil.ts";
import { digestOf } from "../packages/common/canonical.ts";
import { createPlatform, type Platform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { approvedPlanDigest } from "../packages/planning-engine/supervisor.ts";
import { applySkillProfile, loadBundle, lockDigestHolds, lockEntry, reorderProfileSkills, suggestSkillProfile, validateSkillProfile } from "../packages/skills/index.ts";
import type { WorkPackage } from "../packages/contracts/index.ts";

/**
 * Wave 2 B4 (docs/workchunk-w2b-connections-and-ci.md): project skill profiles. A project or repository sets an ordered
 * list of skills; planning locks a change step's profile skills after its workflow skill, as it locks other skills; an
 * approver may drop or reorder them before approval; old plans keep their locks and digests; the scanner's facts suggest
 * a profile.
 */
async function repository(studio: Platform, name: string, files: Record<string, string>) {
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
const NODE_APP = { "package.json": JSON.stringify({ name: "app", scripts: { test: "true" } }) + "\n", "index.js": "module.exports = 1;\n" };
const feature = async (studio: Platform, repoId: string, project?: string) =>
  (await studio.planInitiative((await studio.createInitiative("Change", "Add a total", [repoId], "feature", { test: "true" }, undefined, undefined, undefined, undefined, project)).id));
const profileOf = (wp: WorkPackage) => (wp.spec.profileSkills ?? []).map(o => [o.skill, o.source, o.sourceId]);

// ───────── validation ─────────

test("a profile value is checked against the skill registry and stored in its normal form", async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "validate"), reconcile: false });
  const lookup = (id: string) => studio.registry.skill(id);
  assert.deepEqual(validateSkillProfile(["database.schema.design", { skill: "database.migration", bindingPolicy: "native-required" }], lookup),
    [{ skill: "database.schema.design" }, { skill: "database.migration", bindingPolicy: "native-required" }]);
  assert.deepEqual(validateSkillProfile([], lookup), []);
  const refused: [unknown, RegExp][] = [
    ["database.schema.design", /ordered list/],
    [["no.such.skill"], /not a registered skill/],
    [["workflow.feature"], /workflow skill/],
    [["ui.design", "ui.design"], /twice/],
    [[{ skill: "ui.design", bindingPolicy: "sometimes" }], /bindingPolicy must be one of/],
    [[{ skill: "testing.integration", bindingPolicy: "native-required" }], /has no bundle/],
    [[{ skill: "ui.design", note: "x" }], /unknown field note/],
    [[42], /a skill ID, or \{ skill, bindingPolicy \}/],
    [Array.from({ length: 13 }, () => "ui.design"), /at most 12/],
  ];
  for (const [value, message] of refused) assert.throws(() => validateSkillProfile(value, lookup), message);
});

// ───────── planning ─────────

test("a project's profile reaches its plans after a restart; a repository profile replaces it; another project stays isolated", { timeout: 120_000 }, async () => {
  const dir = join(DATA, "restart");
  let studio = await createPlatform({ dataDir: dir, reconcile: false });
  const shop = await repository(studio, "shop", NODE_APP);
  const blog = await repository(studio, "blog", NODE_APP);
  const other = await repository(studio, "other", NODE_APP);
  studio.scope.createProject({ id: "shop", name: "Shop", repositoryIds: [shop.id, blog.id] }, "tester");
  studio.scope.createProject({ id: "other", name: "Other", repositoryIds: [other.id] }, "tester");
  studio.scope.writeScope("project", "shop", { revision: 0, set: { skillProfile: ["database.schema.design", { skill: "database.migration", bindingPolicy: "native-required" }] } }, "tester");
  studio.scope.writeScope("repository", blog.id, { revision: 0, set: { skillProfile: ["ui.design"] } }, "tester");

  // restart: a new controller over the same data directory
  studio = await createPlatform({ dataDir: dir, reconcile: false });
  const plan = await feature(studio, shop.id, "shop");
  const [wp] = plan.packages;
  assert.deepEqual(wp.spec.skills, ["workflow.feature", "database.schema.design", "database.migration"]);
  const [workflow, schema, migration] = wp.spec.skillLock!;
  assert.deepEqual(workflow, lockEntry(studio.registry.skill("workflow.feature")!), "the workflow skill is locked exactly as before");
  assert.deepEqual([schema.id, schema.bundleDigest, schema.bindingPolicy], ["database.schema.design", loadBundle("database-schema-design").bundle.bundleDigest, "brief-fallback-allowed"]);
  assert.deepEqual([migration.id, migration.bundleDigest, migration.bindingPolicy], ["database.migration", loadBundle("database-migration").bundle.bundleDigest, "native-required"]);
  assert.ok(wp.spec.skillLock!.every(lockDigestHolds));
  assert.deepEqual(profileOf(wp), [["database.schema.design", "project", "shop"], ["database.migration", "project", "shop"]]);
  assert.match(wp.spec.profileSkills![0].revision, /^project:shop:1$/);

  // the repository's own profile replaces the project's for that repository
  const blogPlan = await feature(studio, blog.id, "shop");
  assert.deepEqual(blogPlan.packages[0].spec.skills, ["workflow.feature", "ui.design"]);
  assert.deepEqual(profileOf(blogPlan.packages[0]), [["ui.design", "repository", blog.id]]);

  // another project has no profile: its plan locks only the workflow skill, exactly as before
  const otherPlan = await feature(studio, other.id, "other");
  assert.deepEqual(otherPlan.packages[0].spec.skillLock, [lockEntry(studio.registry.skill("workflow.feature")!)]);
  assert.equal(otherPlan.packages[0].spec.profileSkills, undefined);

  // a review step changes no code, so the profile does not apply to it
  const review = await studio.planInitiative((await studio.createInitiative("Review", "Review totals", [shop.id], "review", undefined, undefined, undefined, undefined, undefined, "shop")).id);
  assert.deepEqual(review.packages[0].spec.skills, ["workflow.review", "review.code"]);
  assert.equal(review.packages[0].spec.profileSkills, undefined);
});

test("a stale profile never stops planning: a skill no longer registered is skipped, and a skill the step already has is not locked twice", () => {
  const wp = { metadata: { id: "WP-01" }, spec: { skills: ["workflow.feature"], skillLock: [], repositories: [{ id: "R" }] } } as unknown as WorkPackage;
  const known = new Map([["ui.design", { id: "ui.design", version: "1.0.0", description: "", requires: [], procedure: [] }], ["workflow.feature", { id: "workflow.feature", version: "1.0.0", description: "", requires: [], procedure: [], workflow: "feature" as const }]]);
  const result = applySkillProfile(wp, [{ skill: "retired.skill" }, { skill: "ui.design" }, { skill: "ui.design" }, { skill: "workflow.feature" }],
    { source: "project", sourceId: "p", revision: "project:p:1" }, id => known.get(id), s => ({ ...s, digest: digestOf(s) }));
  assert.deepEqual(result.added, ["ui.design"]);
  assert.deepEqual(result.skipped.map(s => [s.skill, s.reason]), [["retired.skill", "no longer a registered skill"], ["ui.design", "already part of this step"], ["workflow.feature", "a workflow skill"]]);
  assert.deepEqual(wp.spec.skills, ["workflow.feature", "ui.design"]);
});

// ───────── approval ─────────

const token = (name: string) => createHash("sha256").update(`profiles ${name}`).digest("hex");
const as = (role: string) => ({ authorization: `Bearer ${token(role)}`, origin: "https://studio.test" });

test("an approver drops or reorders a step's profile skills before approval; after approval the plan is fixed", { timeout: 120_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "approve"), reconcile: false });
  const app = Fastify();
  installAccess(app, parseCredentials(["viewer", "operator", "approver"].map(role => ({ id: role, role, token: token(role) })), "https://studio.test"));
  await registerRoutes(app, studio);
  try {
    const repo = await repository(studio, "approve-source", NODE_APP);
    const project = studio.scope.readScope("project", "default");
    studio.scope.writeScope("project", "default", { revision: project.revision, set: { skillProfile: ["database.schema.design", "database.migration", "ui.design"] } }, "tester");
    const plan = await feature(studio, repo.id);
    const wp = plan.packages[0];
    const url = `/api/plans/${plan.id}/packages/${wp.metadata.id}/skill-profile`;
    const post = (role: string, skills: unknown) => app.inject({ method: "POST", url, headers: as(role), payload: { skills } });
    assert.equal((await post("viewer", ["ui.design"])).statusCode, 403);
    assert.equal((await post("operator", ["ui.design"])).statusCode, 403);
    assert.match((await post("approver", ["ui.design", "review.code"])).json().error, /review\.code is not a profile skill of WP-01/);
    assert.match((await post("approver", ["ui.design", "ui.design"])).json().error, /listed twice/);

    // reorder: the database skills move after UI design
    const reordered = await post("approver", ["ui.design", "database.schema.design", "database.migration"]);
    assert.equal(reordered.statusCode, 200, reordered.body);
    assert.deepEqual(wp.spec.skills, ["workflow.feature", "ui.design", "database.schema.design", "database.migration"]);
    assert.deepEqual(wp.spec.skillLock!.map(e => e.id), wp.spec.skills);
    assert.deepEqual(wp.spec.profileSkills!.map(o => o.skill), ["ui.design", "database.schema.design", "database.migration"]);

    // drop: the migration leaves the step entirely, with its PostgreSQL requirement
    const dropped = await post("approver", ["ui.design", "database.schema.design"]);
    assert.deepEqual(dropped.json().dropped, ["database.migration"]);
    assert.deepEqual(wp.spec.skills, ["workflow.feature", "ui.design", "database.schema.design"]);
    assert.ok(!wp.spec.skillLock!.some(e => e.id === "database.migration"));
    const event = studio.ledger.query().filter(e => e.eventType === "plan.package.skill_profile").at(-1)!;
    assert.deepEqual([event.actor.identity, (event.payload as any).dropped], ["approver", ["database.migration"]]);

    studio.approvePlan(plan.id);
    const after = await post("approver", ["ui.design"]);
    assert.equal(after.statusCode, 400);
    assert.match(after.json().error, /chosen before the plan is approved/);
    assert.equal(approvedPlanDigest(plan), plan.approvedDigest, "the approved digest covers the profile skills");

    // with the profile cleared, a new step has no profile skills to reorder
    studio.scope.writeScope("project", "default", { revision: studio.scope.readScope("project", "default").revision, clear: ["skillProfile"] }, "tester");
    const bare = await feature(studio, (await repository(studio, "bare-source", NODE_APP)).id);
    assert.equal(bare.packages[0].spec.profileSkills, undefined);
    assert.match((await app.inject({ method: "POST", url: `/api/plans/${bare.id}/packages/WP-01/skill-profile`, headers: as("approver"), payload: { skills: [] } })).json().error, /no skills from a skill profile/);
  } finally { await app.close(); }
});

test("reordering keeps skills that did not come from the profile in front, in their order", () => {
  const lock = (id: string) => ({ id, version: "1.0.0", description: "", requires: [], procedure: [], digest: id });
  const wp = { metadata: { id: "WP-01" }, spec: { skills: ["workflow.review", "review.code", "a", "b"], skillLock: ["workflow.review", "review.code", "a", "b"].map(lock),
    profileSkills: [{ skill: "a", source: "project", sourceId: "p", revision: "r" }, { skill: "b", source: "project", sourceId: "p", revision: "r" }] } } as unknown as WorkPackage;
  assert.deepEqual(reorderProfileSkills(wp, ["b", "a"]), { kept: ["b", "a"], dropped: [] });
  assert.deepEqual(wp.spec.skills, ["workflow.review", "review.code", "b", "a"]);
  assert.deepEqual(wp.spec.skillLock!.map(e => e.id), ["workflow.review", "review.code", "b", "a"]);
  assert.deepEqual(reorderProfileSkills(wp, []), { kept: [], dropped: ["b", "a"] });
  assert.deepEqual(wp.spec.skills, ["workflow.review", "review.code"]);
  assert.throws(() => reorderProfileSkills(wp, "a"), /list of profile skills/);
});

// ───────── legacy ─────────

test("old plans keep their locks and digests when a profile is set later, and still run", { timeout: 120_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "legacy"), reconcile: false });
  const repo = await repository(studio, "legacy-source", NODE_APP);
  const before = await feature(studio, repo.id);
  before.packages[0].spec.execution.maxAttempts = 1;
  before.packages[0].spec.execution.fixture = { stepDelayMs: 5, edits: [{ path: "index.js", content: "module.exports = 2;\n" }] };
  studio.approvePlan(before.id);
  const snapshot = structuredClone(before.packages);
  const digest = before.approvedDigest;
  assert.equal(before.packages[0].spec.profileSkills, undefined);

  const project = studio.scope.readScope("project", "default");
  studio.scope.writeScope("project", "default", { revision: project.revision, set: { skillProfile: ["database.schema.design"] } }, "tester");
  // the approved plan is untouched: same packages, same locks, same approved digest
  assert.deepEqual(studio.store.state.plans[before.id].packages, snapshot);
  assert.equal(approvedPlanDigest(studio.store.state.plans[before.id]), digest);
  // and it still runs on the fixture with exactly its own locks
  const wp = studio.store.state.plans[before.id].packages[0];
  const ex = await studio.engine.dispatch(before.id, wp.metadata.id, { harness: "fixture" });
  await waitFor(() => ["Succeeded", "Failed", "Cancelled"].includes(ex.state), 60_000, 20);
  assert.equal(ex.state, "Succeeded", ex.error);
  assert.equal(ex.skillEvidence, undefined, "a plan locked without bundles does no skill work");

  // a new plan for the same task takes the profile
  const after = await feature(studio, repo.id);
  assert.deepEqual(after.packages[0].spec.skills, ["workflow.feature", "database.schema.design"]);
});

// ───────── suggestions ─────────

test("the repository scanner's facts suggest a profile, in catalog order, with the reason for each skill", { timeout: 60_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "suggest"), reconcile: false });
  const web = await repository(studio, "web-app", {
    "package.json": JSON.stringify({ name: "web", dependencies: { react: "^18.3.0" }, devDependencies: { "@playwright/test": "^1.49.1" } }) + "\n",
    "src/index.js": "export {};\n" });
  const db = await repository(studio, "orders-db", { "migrations/001_orders.sql": "CREATE TABLE orders (id BIGSERIAL PRIMARY KEY, total NUMERIC NOT NULL);\n" });
  const plain = await repository(studio, "plain", { "README.md": "# plain\n" });
  studio.scope.createProject({ id: "shop", name: "Shop", repositoryIds: [web.id, db.id, plain.id] }, "tester");
  for (const id of [web.id, db.id, plain.id]) await studio.inspectRepository(id);
  const app = Fastify();
  await registerRoutes(app, studio);
  try {
    const all = (await app.inject({ url: "/api/projects/shop/skill-profile/suggestion" })).json();
    assert.deepEqual(all.entries.map((e: any) => e.skill), ["database.schema.design", "database.migration", "ui.design", "testing.browser"]);
    const why = (skill: string) => all.reasons.filter((r: any) => r.skill === skill).map((r: any) => [r.repository, r.path ?? null]);
    assert.deepEqual(why("database.migration"), [["orders-db", "migrations/001_orders.sql"]]);
    assert.match(all.reasons.find((r: any) => r.skill === "database.schema.design").why, /SQL migrations present/);
    assert.deepEqual(why("testing.browser"), [["web-app", "package.json"]]);
    assert.deepEqual(why("ui.design"), [["web-app", null]]);
    assert.deepEqual(all.notScanned, []);
    // one repository only; a repository with nothing to go on suggests nothing
    assert.deepEqual((await app.inject({ url: `/api/projects/shop/skill-profile/suggestion?repositoryId=${db.id}` })).json().entries, [{ skill: "database.schema.design" }, { skill: "database.migration" }]);
    assert.deepEqual((await app.inject({ url: `/api/projects/shop/skill-profile/suggestion?repositoryId=${plain.id}` })).json().entries, []);
    assert.equal((await app.inject({ url: "/api/projects/shop/skill-profile/suggestion?repositoryId=nope" })).statusCode, 404);
    // the suggestion is a valid profile as it stands
    const saved = await app.inject({ method: "PUT", url: "/api/scopes/project/shop/settings", payload: { revision: 0, set: { skillProfile: all.entries } } });
    assert.equal(saved.statusCode, 200, saved.body);
  } finally { await app.close(); }
  // only registered skills are suggested
  assert.deepEqual(suggestSkillProfile([{ id: "r", name: "r", profile: studio.store.state.profiles[db.id] }], () => undefined).entries, []);
});
