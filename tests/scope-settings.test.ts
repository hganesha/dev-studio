import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { checkedGit } from "../packages/common/fsutil.ts";
import { join } from "node:path";
import Fastify from "fastify";
import { createPlatform, type Platform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { OperationalStore } from "../packages/persistence/store.ts";
import { approvedPlanDigest } from "../packages/planning-engine/supervisor.ts";
import { DEFAULT_PROJECT_ID, DEFAULT_STUDIO_WORKSPACE_ID } from "../packages/contracts/index.ts";
import type { PlanProposer, PlanProposerInput } from "../packages/planning-engine/plan-proposer.ts";

/**
 * Wave 1, track B2: Studio workspaces, projects and effective settings. A setting resolves from the task's explicit choice,
 * then its repository, project, workspace, the installation and the shipped seed; writes are guarded by revisions.
 */
const human = { type: "human", identity: "tester" } as const;

/** Records what the planner was asked and declines, so the plan falls back to one step without a model. */
class RecordingProposer implements PlanProposer {
  calls: PlanProposerInput[] = [];
  async propose(input: PlanProposerInput): Promise<{ raw: unknown; via: string }> { this.calls.push(input); throw new Error("no model in this test"); }
}

async function serve(p: Platform) {
  const app = Fastify();
  await registerRoutes(app, p);
  const call = async (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, ...(payload !== undefined && { payload: payload as object }) });
    return { status: res.statusCode, body: res.body ? res.json<any>() : undefined };
  };
  return { app, call };
}

/** Names a variant of a prompt: a saved copy of its active revision. */
function variant(p: Platform, id: "planning.decompose" | "dispatch.task-brief", name: string) {
  const active = p.prompts.resolve(id);
  const saved = p.prompts.save(id, { body: active.body, params: active.params, note: `${name} variant` }, human);
  p.prompts.setVariant(id, name, saved.revision, human);
}

test("legacy data migrates into the default workspace and project, and approved plans keep their digests", async () => {
  const dir = join(DATA, "legacy");
  const before = await createPlatform({ dataDir: dir, reconcile: false });
  const [repo] = await before.bootstrapFixtures(["node-service"]);
  const ini = await before.createInitiative("Legacy task", "Demo", [repo.id], "demo");
  const plan = await before.planInitiative(ini.id);
  before.approvePlan(plan.id, "approver");

  // the file as an older Studio wrote it: no workspaces, no projects, tasks without a project
  const file = join(dir, "operational.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  delete raw.studioWorkspaces; delete raw.projects; delete raw.repositorySettings; delete raw.settings.installation;
  for (const task of Object.values<any>(raw.initiatives)) delete task.projectId;
  writeFileSync(file, JSON.stringify(raw));

  const store = new OperationalStore(dir);
  assert.equal(store.state.studioWorkspaces[DEFAULT_STUDIO_WORKSPACE_ID]?.id, "default");
  const project = store.state.projects[DEFAULT_PROJECT_ID];
  assert.equal(project.studioWorkspaceId, DEFAULT_STUDIO_WORKSPACE_ID);
  assert.deepEqual(project.repositoryIds, [repo.id], "every registered repository joins the default project");
  assert.equal(store.state.initiatives[ini.id].projectId, undefined, "legacy tasks are read as default, not rewritten");
  const legacy = store.state.plans[plan.id];
  assert.equal(approvedPlanDigest(legacy), legacy.approvedDigest, "the approved plan digest is unchanged");

  const after = await createPlatform({ dataDir: dir, reconcile: false });
  const { app, call } = await serve(after);
  try {
    const effective = await call("GET", `/api/effective-settings?initiativeId=${ini.id}`);
    assert.equal(effective.status, 200);
    assert.deepEqual(effective.body.scope, { studioWorkspaceId: "default", projectId: "default", repositoryIds: [repo.id], initiativeId: ini.id });
    assert.equal(effective.body.settings.decompose.source, "seed");
    assert.equal(effective.body.settings.decompose.value, false);
    assert.equal(effective.body.settings.briefVariant.value, null);
    const projects = await call("GET", "/api/projects");
    assert.deepEqual(projects.body.map((p: any) => p.id), ["default"]);
    assert.deepEqual(projects.body[0].repositories, [{ id: repo.id, name: repo.name }]);
    // the approved legacy plan is still dispatchable as it was
    assert.ok(after.engine.readiness(plan.id).some(r => r.ready));
    const tasks = await call("GET", "/api/initiatives?projectId=default");
    assert.ok(tasks.body.some((t: any) => t.id === ini.id), "a legacy task is listed under the default project");
  } finally {
    await app.close();
  }
});

test("after a restart one project's choices still apply and another project's defaults stay isolated", async () => {
  const dir = join(DATA, "restart");
  const proposer = new RecordingProposer();
  let studio = await createPlatform({ dataDir: dir, reconcile: false, planProposer: proposer });
  const [repo] = await studio.bootstrapFixtures(["node-service"]);
  variant(studio, "planning.decompose", "wide");
  variant(studio, "dispatch.task-brief", "terse");
  let { app, call } = await serve(studio);
  // the same repository in two projects: only the project decides
  assert.equal((await call("POST", "/api/projects", { id: "alpha", name: "Alpha", repositoryIds: [repo.id] })).status, 201);
  assert.equal((await call("POST", "/api/projects", { id: "beta", name: "Beta", repositoryIds: [repo.id] })).status, 201);
  assert.equal((await call("POST", "/api/projects", { id: "gamma", name: "alpha" })).status, 409, "project names are unique in a workspace");
  const saved = await call("PUT", "/api/scopes/project/alpha/settings", { revision: 0,
    set: { decompose: true, planningVariant: "wide", briefVariant: "terse", modelTiers: { fixture: { high: { model: "alpha-large" } } } } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.revision, 1);
  assert.equal((await call("PUT", "/api/scopes/project/alpha/settings", { revision: 1, set: { briefVariant: "no-such-variant" } })).status, 400);
  await app.close();

  // restart: a new controller over the same data directory
  studio = await createPlatform({ dataDir: dir, reconcile: false, planProposer: proposer });
  ({ app, call } = await serve(studio));
  try {
    const alpha = (await call("GET", "/api/effective-settings?projectId=alpha")).body;
    const beta = (await call("GET", "/api/effective-settings?projectId=beta")).body;
    assert.deepEqual([alpha.settings.decompose.value, alpha.settings.decompose.source, alpha.settings.decompose.sourceId, alpha.settings.decompose.revision],
      [true, "project", "alpha", "project:alpha:1"]);
    assert.equal(alpha.settings.decompose.inherited.source, "seed");
    assert.equal(alpha.settings.planningVariant.value, "wide");
    assert.equal(alpha.settings.briefVariant.value, "terse");
    assert.equal(alpha.settings.modelTiers.source, "project");
    assert.equal(alpha.settings.modelTiers.value.fixture.high.model, "alpha-large");
    assert.deepEqual([beta.settings.decompose.value, beta.settings.decompose.source], [false, "seed"]);
    assert.deepEqual([beta.settings.planningVariant.value, beta.settings.briefVariant.value], [null, null]);
    assert.equal(beta.settings.modelTiers.source, "seed");
    assert.notEqual(beta.settings.modelTiers.value.fixture.high?.model, "alpha-large");

    const make = async (projectId: string, extra: object = {}) => {
      const res = await call("POST", "/api/initiatives", { title: `Task in ${projectId}`, objective: "Add a farewell helper", repositoryIds: [repo.id], workflow: "feature", projectId, ...extra });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    };
    const inAlpha = await make("alpha"), inBeta = await make("beta");
    assert.equal(inAlpha.projectId, "alpha");
    assert.equal(inAlpha.decompose, undefined, "an inherited default is not copied onto the task");

    // planning: alpha's task is broken into steps with alpha's planning variant; beta's is planned as one step
    const planA = (await call("POST", `/api/initiatives/${inAlpha.id}/plan`, {})).body;
    assert.equal(proposer.calls.length, 1, "only the alpha task asked the planner to split it");
    assert.equal(planA.promptVariant, "wide");
    const planB = (await call("POST", `/api/initiatives/${inBeta.id}/plan`, {})).body;
    assert.equal(proposer.calls.length, 1);
    assert.equal(planB.promptVariant, undefined);

    // dispatch: alpha's steps get alpha's brief variant and tier table; beta's get neither
    assert.equal(studio.briefChoice(undefined, planA.id)?.variant, "terse");
    assert.equal(studio.briefChoice(undefined, planB.id), undefined);
    assert.equal(studio.briefChoice("terse", planB.id)?.variant, "terse", "an explicit choice still applies anywhere");
    const tiersA = studio.scope.tierTableFor(inAlpha.id)!, tiersB = studio.scope.tierTableFor(inBeta.id)!;
    assert.equal(tiersA.table.fixture?.high?.model, "alpha-large");
    assert.deepEqual(tiersA.sourceOf("fixture", "high"), { source: "project", id: "alpha" });
    assert.notEqual(tiersB.table.fixture?.high?.model, "alpha-large");
    assert.equal(tiersB.sourceOf("fixture", "high"), undefined);

    // an explicit task choice beats the project default, and says what it overrides
    const explicit = await make("alpha", { decompose: false });
    const forTask = (await call("GET", `/api/effective-settings?initiativeId=${explicit.id}`)).body;
    assert.deepEqual([forTask.settings.decompose.value, forTask.settings.decompose.source], [false, "task"]);
    assert.deepEqual([forTask.settings.decompose.inherited.value, forTask.settings.decompose.inherited.source], [true, "project"]);

    // a repository default sits between the task and the project
    const repoWrite = await call("PUT", `/api/scopes/repository/${repo.id}/settings`, { revision: 0, set: { briefVariant: "terse" } });
    assert.equal(repoWrite.status, 200);
    const withRepo = (await call("GET", `/api/effective-settings?initiativeId=${inBeta.id}`)).body;
    assert.deepEqual([withRepo.settings.briefVariant.value, withRepo.settings.briefVariant.source], ["terse", "repository"]);

    // the Work list filter
    const listed = (await call("GET", "/api/initiatives?projectId=beta")).body.map((t: any) => t.id);
    assert.deepEqual(listed, [inBeta.id]);
    const summaries = (await call("GET", "/api/summaries?projectId=alpha")).body.map((s: any) => s.initiativeId).sort();
    assert.deepEqual(summaries, [inAlpha.id, explicit.id].sort());
  } finally {
    await app.close();
  }
});

test("a stale write is rejected with the current value, and a policy lock holds against narrower scopes", async () => {
  const dir = join(DATA, "stale");
  const studio = await createPlatform({ dataDir: dir, reconcile: false });
  const [repo] = await studio.bootstrapFixtures(["node-service"]);
  const { app, call } = await serve(studio);
  try {
    assert.equal((await call("POST", "/api/projects", { id: "beta", name: "Beta", repositoryIds: [repo.id] })).status, 201);
    const first = await call("PUT", "/api/scopes/project/beta/settings", { revision: 0, set: { decompose: true } });
    assert.equal(first.status, 200);
    // a second person saves against the revision they loaded before the first save
    const stale = await call("PUT", "/api/scopes/project/beta/settings", { revision: 0, set: { decompose: false } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, "stale-revision");
    assert.match(stale.body.error, /Reload and compare/);
    assert.equal(stale.body.current.revision, 1);
    assert.equal(stale.body.current.defaults.decompose, true, "the response carries the value to compare against");
    assert.equal(studio.store.state.projects.beta.settings.defaults.decompose, true, "the stale write changed nothing");
    // clearing goes back to the inherited value
    const cleared = await call("PUT", "/api/scopes/project/beta/settings", { revision: 1, clear: ["decompose"] });
    assert.equal(cleared.status, 200);
    assert.equal((await call("GET", "/api/effective-settings?projectId=beta")).body.settings.decompose.source, "seed");

    // project membership changes are revision-guarded too
    const project = (await call("GET", "/api/projects/beta")).body;
    assert.equal((await call("PUT", "/api/projects/beta", { revision: project.revision, name: "Beta team" })).status, 200);
    const staleProject = await call("PUT", "/api/projects/beta", { revision: project.revision, repositoryIds: [] });
    assert.equal(staleProject.status, 409);
    assert.equal(staleProject.body.current.name, "Beta team");

    // the workspace locks decomposition off: the project cannot set it, and a task cannot choose otherwise
    const workspace = (await call("GET", "/api/scopes/workspace/default/settings")).body;
    const locked = await call("PUT", "/api/scopes/workspace/default/settings", { revision: workspace.revision, set: { decompose: false },
      lock: { decompose: "Plans are reviewed as one step" } });
    assert.equal(locked.status, 200);
    const beta = (await call("GET", "/api/scopes/project/beta/settings")).body;
    const refused = await call("PUT", "/api/scopes/project/beta/settings", { revision: beta.revision, set: { decompose: true } });
    assert.equal(refused.status, 423);
    assert.equal(refused.body.code, "policy-locked");
    const effective = (await call("GET", "/api/effective-settings?projectId=beta")).body.settings.decompose;
    assert.deepEqual([effective.value, effective.source, effective.lock.scope, effective.lock.reason], [false, "workspace", "workspace", "Plans are reviewed as one step"]);
    const task = await call("POST", "/api/initiatives", { title: "Split me", objective: "Split me", repositoryIds: [repo.id], workflow: "feature", projectId: "beta", decompose: true });
    assert.equal(task.status, 423, "a policy lock keeps its status and body through the task routes");
    assert.equal(task.body.code, "policy-locked");
    assert.match(task.body.error, /Policy locked/);
    // a repository in the project, not in the request's project, is refused
    assert.equal((await call("POST", "/api/projects", { id: "empty", name: "Empty" })).status, 201);
    const outside = await call("POST", "/api/initiatives", { title: "x", objective: "x", repositoryIds: [repo.id], workflow: "feature", projectId: "empty" });
    assert.equal(outside.status, 400);
    assert.match(outside.body.error, /not in project Empty/);
    // projects with tasks are kept; the default project cannot be removed
    assert.equal((await call("DELETE", "/api/projects/default")).status, 409);
    assert.equal((await call("DELETE", "/api/projects/empty")).status, 200);
  } finally {
    await app.close();
  }
});

test("a policy-locked model tier holds against runner and environment defaults", async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "tier-lock"), reconcile: false });
  const [repo] = await studio.bootstrapFixtures(["node-service"]);
  const { app, call } = await serve(studio);
  try {
    studio.store.mutate(s => { s.settings.runnerModelTiers = { "runner-1": { fixture: { medium: { model: "runner-model" } } } }; });
    const task = (await call("POST", "/api/initiatives", { title: "Tiers", objective: "Tiers", repositoryIds: [repo.id], workflow: "feature" })).body;
    const run = (id: string) => {
      const ex: any = { id: "EX-tier", initiativeId: id, harness: "fixture" };
      const wp: any = { spec: { complexity: { level: "medium" }, execution: {} } };
      const copy = (studio.engine as any).withModelTier(ex, wp, {}, {}, { runnerId: "runner-1" });
      return { model: copy.spec.execution.model, source: ex.modelTier.source };
    };
    // unlocked: the runner's default wins over the workspace's table, as before scopes existed
    const workspace = (await call("GET", "/api/scopes/workspace/default/settings")).body;
    assert.equal((await call("PUT", "/api/scopes/workspace/default/settings", { revision: workspace.revision, set: { modelTiers: { fixture: { medium: { model: "policy-model" } } } } })).status, 200);
    assert.deepEqual(run(task.id), { model: "runner-model", source: "runner" });
    // locked: nothing narrower changes it, the runner included
    const again = (await call("GET", "/api/scopes/workspace/default/settings")).body;
    assert.equal((await call("PUT", "/api/scopes/workspace/default/settings", { revision: again.revision, lock: { modelTiers: "Approved models only" } })).status, 200);
    assert.deepEqual(run(task.id), { model: "policy-model", source: "workspace" });
  } finally {
    await app.close();
  }
});

// ───────── wave 2, track B3: each harness's integration and protocol as a scoped setting ─────────
test("a project's harness integration applies to its next attempt, another project keeps its own, and an unavailable choice fails preflight before a turn", { timeout: 120_000 }, async () => {
  const dir = join(DATA, "integrations");
  let studio = await createPlatform({ dataDir: dir });
  const source = join(DATA, "integrations-repo");
  mkdirSync(source);
  await checkedGit(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "base.txt"), "baseline\n");
  await checkedGit(source, "add", "-A");
  await checkedGit(source, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "baseline");
  const repo = await studio.registerRepository(source);
  let { app, call } = await serve(studio);
  for (const id of ["alpha", "beta", "gamma"]) assert.equal((await call("POST", "/api/projects", { id, name: id, repositoryIds: [repo.id] })).status, 201);

  // only known harnesses, each harness's own integration IDs, and cli, acp or auto
  for (const [value, message] of [[{ fixture: { integration: "codex.exec" } }, /not an integration of fixture/], [{ fixture: { protocol: "ssh" } }, /cli, acp or auto/],
      [{ robot: { protocol: "cli" } }, /unknown agent robot/], [{ fixture: {} }, /needs an integration or a protocol/],
      [{ fixture: { protocol: "cli", model: "x" } }, /only integration and protocol/], [["fixture"], /maps an agent/]] as const) {
    const refused = await call("PUT", "/api/scopes/project/alpha/settings", { revision: 0, set: { harnessIntegrations: value } });
    assert.equal(refused.status, 400, JSON.stringify(value));
    assert.match(refused.body.error, message);
  }
  assert.equal((await call("PUT", "/api/scopes/project/alpha/settings", { revision: 0, set: { harnessIntegrations: { fixture: { integration: "fixture.acp", protocol: "acp" } } } })).status, 200);
  assert.equal((await call("PUT", "/api/scopes/workspace/default/settings", { revision: 0, set: { harnessIntegrations: { codex: { integration: "codex.exec", protocol: "cli" } } } })).status, 200);
  assert.equal((await call("PUT", "/api/scopes/project/gamma/settings", { revision: 0, set: { harnessIntegrations: { fixture: { integration: "fixture.cli", protocol: "cli" } } } })).status, 200);
  await app.close();

  // restart: the choices are read back from the data directory
  studio = await createPlatform({ dataDir: dir });
  ({ app, call } = await serve(studio));
  try {
    const alpha = (await call("GET", "/api/effective-settings?projectId=alpha")).body.settings.harnessIntegrations;
    assert.deepEqual(alpha.value.fixture, { integration: "fixture.acp", protocol: "acp" });
    assert.deepEqual(alpha.value.codex, { integration: "codex.exec", protocol: "cli" }, "a harness the project does not name keeps the workspace's choice");
    assert.deepEqual(alpha.value.claude, { integration: "auto", protocol: "cli" }, "and one nobody names keeps the YAML seed");
    assert.deepEqual([alpha.source, alpha.sourceId, alpha.sources.fixture, alpha.sources.codex, alpha.sources.claude],
      ["project", "alpha", { source: "project", sourceId: "alpha" }, { source: "workspace", sourceId: "default" }, { source: "seed" }]);
    assert.deepEqual(alpha.inherited.value.fixture, { integration: "auto", protocol: "cli" });
    const beta = (await call("GET", "/api/effective-settings?projectId=beta")).body.settings.harnessIntegrations;
    assert.deepEqual([beta.value.fixture, beta.sources.fixture], [{ integration: "auto", protocol: "cli" }, { source: "seed" }]);

    // Settings → Agents: runner probes with their time, the verified list, and a preflight for a choice before any task runs
    const inventory = (await call("GET", "/api/harness-integrations")).body;
    assert.deepEqual(inventory.acpVerified, ["fixture", "opencode"]);
    const local = inventory.runners.find((r: any) => r.runnerId === studio.local.runnerId);
    assert.equal(local.probes["fixture.acp"].ok, true);
    assert.ok(Date.parse(local.probes["fixture.acp"].at), "each probe carries its time");
    const unverified = (await call("GET", "/api/harness-integrations/preflight?harness=claude&protocol=acp")).body;
    assert.equal(unverified.ready, false);
    assert.match(unverified.results.find((r: any) => r.runnerId === studio.local.runnerId).reason, /ACP is not verified for claude/);
    const planned = (await call("GET", "/api/harness-integrations/preflight?harness=claude&integration=claude.agent-sdk")).body;
    assert.equal(planned.ready, false);
    assert.match(planned.results.find((r: any) => r.runnerId === studio.local.runnerId).reason, /planned and has no Studio adapter/);
    const ready = (await call("GET", "/api/harness-integrations/preflight?harness=fixture&protocol=acp")).body;
    assert.equal(ready.ready, true);
    assert.equal(ready.results.find((r: any) => r.runnerId === studio.local.runnerId).integration, "fixture.acp");
    assert.equal((await call("GET", "/api/harness-integrations/preflight?harness=fixture&integration=codex.exec")).status, 400);

    const run = async (projectId: string, harness: "fixture") => {
      const task = await studio.createInitiative(`Notes in ${projectId}`, "Write notes.txt", [repo.id], "feature", { test: "true" }, undefined, undefined, undefined, undefined, projectId);
      const plan = await studio.planInitiative(task.id);
      const wp = plan.packages[0];
      wp.spec.scope = { writable: ["notes.txt"], protected: [] };
      wp.spec.execution = { ...wp.spec.execution, preferredHarness: harness, fallbackHarnesses: [], maxAttempts: 1,
        fixture: { stepDelayMs: 5, edits: [{ path: "notes.txt", content: "hello\n" }] } };
      studio.approvePlan(plan.id);
      const ex = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness });
      const terminal = () => ["Succeeded", "Failed", "Cancelled", "Interrupted"].includes(studio.store.state.executions[ex.executionId].state);
      await waitFor(terminal, 60_000, 30);
      return studio.store.state.executions[ex.executionId];
    };
    const inAlpha = await run("alpha", "fixture");
    assert.equal(inAlpha.integration?.id, "fixture.acp", inAlpha.error);
    assert.deepEqual(inAlpha.integrationSetting, { source: "project", sourceId: "alpha" });
    assert.equal(inAlpha.state, "Succeeded", inAlpha.error);
    const inBeta = await run("beta", "fixture");
    assert.equal(inBeta.integration?.id, "fixture.cli", "another project keeps its own (the seed)");
    assert.deepEqual(inBeta.integrationSetting, { source: "seed" });

    // gamma requires the fixture's CLI integration, and this runner's probe reports it unavailable
    const fixture = studio.harnesses.fixture;
    const discover = fixture.discover.bind(fixture);
    fixture.discover = async (force?: boolean) => ({ ...await discover(force), available: false });
    let inGamma;
    try { inGamma = await run("gamma", "fixture"); } finally { fixture.discover = discover; }
    assert.equal(inGamma.state, "Failed");
    assert.deepEqual(inGamma.integrationSetting, { source: "project", sourceId: "gamma" });
    assert.match(inGamma.error!, /integration preflight failed for fixture\.cli: executable unavailable/);
    const events = studio.ledger.query({ executionId: inGamma.executionId }).map(e => e.eventType);
    assert.ok(!events.includes("agent.execution.started"), "no model turn started");
    assert.ok(!events.includes("environment.lease.acquired"), "it failed before the lease and launch");
  } finally {
    await app.close();
  }
});

// wave2-B4: the skillProfile key (docs/workchunk-w2b-connections-and-ci.md B4)
test("a skill profile is set on a project or a repository, checked against the skill registry, and a project lock holds it for the project's repositories", async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "skill-profile"), reconcile: false });
  const [repo] = await studio.bootstrapFixtures(["node-service"]);
  const { app, call } = await serve(studio);
  try {
    assert.equal((await call("POST", "/api/projects", { id: "shop", name: "Shop", repositoryIds: [repo.id] })).status, 201);
    // only a project or a repository sets a profile
    const workspace = (await call("GET", "/api/scopes/workspace/default/settings")).body;
    const atWorkspace = await call("PUT", "/api/scopes/workspace/default/settings", { revision: workspace.revision, set: { skillProfile: ["ui.design"] } });
    assert.deepEqual([atWorkspace.status, atWorkspace.body.error], [400, "A skill profile is set on a project or on a repository"]);
    const installation = (await call("GET", "/api/scopes/installation/installation/settings")).body;
    assert.equal((await call("PUT", "/api/scopes/installation/installation/settings", { revision: installation.revision, set: { skillProfile: ["ui.design"] } })).status, 400);
    // values are checked against the registry
    for (const [value, message] of [[["no.such.skill"], /not a registered skill/], [["workflow.feature"], /workflow skill/],
      [[{ skill: "testing.integration", bindingPolicy: "native-required" }], /has no bundle/]] as const) {
      const refused = await call("PUT", "/api/scopes/project/shop/settings", { revision: 0, set: { skillProfile: value } });
      assert.equal(refused.status, 400);
      assert.match(refused.body.error, message);
    }
    const saved = await call("PUT", "/api/scopes/project/shop/settings", { revision: 0, set: { skillProfile: ["database.schema.design", { skill: "testing.browser", bindingPolicy: "native-required" }] } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.defaults.skillProfile, [{ skill: "database.schema.design" }, { skill: "testing.browser", bindingPolicy: "native-required" }]);
    // a repository overrides the project's profile, and effective settings say where each comes from
    assert.equal((await call("PUT", `/api/scopes/repository/${repo.id}/settings`, { revision: 0, set: { skillProfile: ["ui.design"] } })).status, 200);
    const forRepo = (await call("GET", `/api/effective-settings?projectId=shop&repositoryId=${repo.id}`)).body.settings.skillProfile;
    assert.deepEqual([forRepo.value, forRepo.source, forRepo.inherited.source], [[{ skill: "ui.design" }], "repository", "project"]);
    const forProject = (await call("GET", "/api/effective-settings?projectId=shop")).body.settings.skillProfile;
    assert.deepEqual([forProject.value.map((e: any) => e.skill), forProject.source], [["database.schema.design", "testing.browser"], "project"]);
    assert.equal((await call("GET", "/api/effective-settings?projectId=default")).body.settings.skillProfile.source, "seed");
    // the project locks its profile: the repository can no longer change it, and planning uses the project's
    const project = (await call("GET", "/api/scopes/project/shop/settings")).body;
    assert.equal((await call("PUT", "/api/scopes/project/shop/settings", { revision: project.revision, lock: { skillProfile: "Every service uses the database skills" } })).status, 200);
    const repoRecord = (await call("GET", `/api/scopes/repository/${repo.id}/settings`)).body;
    const blocked = await call("PUT", `/api/scopes/repository/${repo.id}/settings`, { revision: repoRecord.revision, set: { skillProfile: [] } });
    assert.deepEqual([blocked.status, blocked.body.code], [423, "policy-locked"]);
    const plan = await studio.planInitiative((await studio.createInitiative("Change", "Change it", [repo.id], "feature", { test: "npm test" }, undefined, undefined, undefined, undefined, "shop")).id);
    assert.deepEqual(plan.packages[0].spec.profileSkills!.map(o => [o.skill, o.source, o.sourceId]), [["database.schema.design", "project", "shop"], ["testing.browser", "project", "shop"]]);
    assert.equal(plan.packages[0].spec.skillLock!.find(e => e.id === "testing.browser")!.bindingPolicy, "native-required");
  } finally {
    await app.close();
  }
});

// wave2-B2: the execution profile is a scoped key like the others
test("a locked execution profile holds against the project, the repository and a task's own choice", async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "profile-lock"), reconcile: false });
  const [repo] = await studio.bootstrapFixtures(["node-service"]);
  const { app, call } = await serve(studio);
  try {
    const approved = (await call("POST", "/api/execution-profiles", { name: "Approved", harness: "fixture" })).body;
    const other = (await call("POST", "/api/execution-profiles", { name: "Other", harness: "fixture" })).body;
    assert.equal((await call("POST", "/api/projects", { id: "beta", name: "Beta", repositoryIds: [repo.id] })).status, 201);
    // unlocked, the project's choice wins over the workspace's and says what it overrides
    assert.equal((await call("PUT", "/api/scopes/workspace/default/settings", { revision: 0, set: { executionProfile: approved.id } })).status, 200);
    assert.equal((await call("PUT", "/api/scopes/project/beta/settings", { revision: 0, set: { executionProfile: other.id } })).status, 200);
    let effective = (await call("GET", "/api/effective-settings?projectId=beta")).body.settings.executionProfile;
    assert.deepEqual([effective.value, effective.source, effective.inherited.value, effective.inherited.source], [other.id, "project", approved.id, "workspace"]);
    // a profile of another Studio workspace is refused for this one's project
    assert.equal((await call("POST", "/api/studio-workspaces", { id: "elsewhere", name: "Elsewhere" })).status, 201);
    const foreign = (await call("POST", "/api/execution-profiles", { name: "Foreign", harness: "fixture", studioWorkspaceId: "elsewhere" })).body;
    assert.match((await call("PUT", "/api/scopes/project/beta/settings", { revision: 1, set: { executionProfile: foreign.id } })).body.error, /another Studio workspace/);

    // the workspace locks its profile: it applies to the project, and nothing narrower can change it
    assert.equal((await call("PUT", "/api/scopes/workspace/default/settings", { revision: 1, lock: { executionProfile: "Runs use the approved gateway" } })).status, 200);
    effective = (await call("GET", "/api/effective-settings?projectId=beta")).body.settings.executionProfile;
    assert.deepEqual([effective.value, effective.source, effective.lock.scope, effective.lock.reason], [approved.id, "workspace", "workspace", "Runs use the approved gateway"]);
    const project = await call("PUT", "/api/scopes/project/beta/settings", { revision: 1, set: { executionProfile: other.id } });
    assert.deepEqual([project.status, project.body.code], [423, "policy-locked"]);
    assert.equal((await call("PUT", `/api/scopes/repository/${repo.id}/settings`, { revision: 0, set: { executionProfile: other.id } })).status, 423);
    const task = (await call("POST", "/api/initiatives", { title: "Locked", objective: "Locked", repositoryIds: [repo.id], workflow: "feature", projectId: "beta" })).body;
    const chosen = await call("POST", `/api/initiatives/${task.id}/execution-profile`, { profileId: other.id });
    assert.deepEqual([chosen.status, chosen.body.code], [423, "policy-locked"]);
    assert.equal((await call("POST", `/api/initiatives/${task.id}/execution-profile`, { profileId: approved.id })).status, 200, "choosing the locked value itself is fine");
    assert.equal(studio.models.planProfile(task.id)?.id, approved.id);
  } finally {
    await app.close();
  }
});
