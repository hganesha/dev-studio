import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Fastify from "fastify";
import { createPlatform, type Platform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { checkedGit } from "../packages/common/fsutil.ts";
import { approvedPlanDigest } from "../packages/planning-engine/supervisor.ts";
import { digestOf } from "../packages/common/canonical.ts";
import type { ExecutionAttempt } from "../packages/contracts/index.ts";

/**
 * wave2-B2: execution profiles. A profile names a harness, its integration, a model connection and a tier table. The scoped
 * key `executionProfile` picks one (task → repository → project → workspace → installation, locks honoured); a plan pins the
 * one its task resolved to, and a plan without one routes and digests exactly as before profiles.
 */
const KEY = "sk-ant-fixture-profile-0123456789";
const keyFile = () => join(mkdtempSync(join(tmpdir(), "devstudio-key-")), "secrets.key");
const terminal = (e: ExecutionAttempt) => ["Succeeded", "Failed", "Cancelled"].includes(e.state);

async function serve(p: Platform) {
  const app = Fastify();
  await registerRoutes(app, p);
  const call = async (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, ...(payload !== undefined && { payload: payload as object }) });
    return { status: res.statusCode, body: res.body ? res.json<any>() : undefined };
  };
  return { app, call };
}

async function repoIn(p: Platform, root: string, name: string) {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  for (const [file, content] of Object.entries({ "money.js": "exports.total = (a, b) => a + b;\n", "test.cjs": "require('./money.js');\n" })) {
    mkdirSync(dirname(join(path, file)), { recursive: true }); writeFileSync(join(path, file), content);
  }
  await checkedGit(path, "init", "-q", "-b", "main");
  await checkedGit(path, "add", "-A");
  await checkedGit(path, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "baseline");
  const repo = await p.registerRepository(path, name);
  await p.inspectRepository(repo.id);
  return repo;
}

test("a profile's parts are checked against each other, and edits are revision-guarded", async () => {
  const dir = join(DATA, "validation");
  const p = await createPlatform({ dataDir: join(dir, "data"), reconcile: false, secretsKeyFile: keyFile() });
  const { app, call } = await serve(p);
  try {
    const anthropic = (await call("POST", "/api/model-connections", { name: "Anthropic", provider: "anthropic", key: KEY })).body;
    assert.equal((await call("POST", "/api/execution-profiles", { name: "x", harness: "nobody" })).status, 400);
    assert.match((await call("POST", "/api/execution-profiles", { name: "x", harness: "claude", integration: "codex.exec" })).body.error, /not an integration of claude/);
    assert.match((await call("POST", "/api/execution-profiles", { name: "x", harness: "codex", connectionId: anthropic.id })).body.error, /codex cannot use a Anthropic connection/);
    assert.match((await call("POST", "/api/execution-profiles", { name: "x", harness: "claude", modelTiers: { codex: { low: { model: "m" } } } })).body.error, /names only its own harness/);
    // a connection of another Studio workspace cannot be bound
    assert.equal((await call("POST", "/api/studio-workspaces", { id: "other", name: "Other" })).status, 201);
    const elsewhere = (await call("POST", "/api/model-connections", { name: "Elsewhere", provider: "anthropic", key: KEY, studioWorkspaceId: "other" })).body;
    assert.match((await call("POST", "/api/execution-profiles", { name: "x", harness: "claude", connectionId: elsewhere.id })).body.error, /another Studio workspace/);

    const made = await call("POST", "/api/execution-profiles", { name: "Claude on Anthropic", harness: "claude", integration: "claude.cli", connectionId: anthropic.id,
      modelTiers: { claude: { high: { model: "claude-fixture-large" } } } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await call("POST", "/api/execution-profiles", { name: "claude on anthropic", harness: "claude" })).status, 409, "names are unique in a workspace");
    const edited = await call("PUT", `/api/execution-profiles/${made.body.id}`, { revision: 1, connectionId: null });
    assert.deepEqual([edited.status, edited.body.revision, edited.body.connectionId, edited.body.integration], [200, 2, undefined, "claude.cli"]);
    const stale = await call("PUT", `/api/execution-profiles/${made.body.id}`, { revision: 1, name: "Late" });
    assert.deepEqual([stale.status, stale.body.code], [409, "stale-revision"]);

    // a profile a scope still chooses is kept
    assert.equal((await call("PUT", "/api/scopes/workspace/default/settings", { revision: 0, set: { executionProfile: made.body.id } })).status, 200);
    assert.equal((await call("DELETE", `/api/execution-profiles/${made.body.id}`)).status, 409);
    assert.equal((await call("PUT", "/api/scopes/workspace/default/settings", { revision: 1, clear: ["executionProfile"] })).status, 200);
    assert.equal((await call("DELETE", `/api/execution-profiles/${made.body.id}?revision=2`)).status, 200);
  } finally {
    await app.close();
  }
});

test("a project's profile applies to its tasks after a restart, and another project's tasks stay on the legacy route", { timeout: 120_000 }, async () => {
  const dir = join(DATA, "restart");
  let p = await createPlatform({ dataDir: join(dir, "data"), reconcile: false, secretsKeyFile: join(dir, "key", "secrets.key") });
  const repo = await repoIn(p, dir, "money");
  let { app, call } = await serve(p);
  const connection = (await call("POST", "/api/model-connections", { name: "Anthropic", provider: "anthropic", key: KEY })).body;
  const profile = (await call("POST", "/api/execution-profiles", { name: "Alpha fixture", harness: "fixture", connectionId: connection.id,
    modelTiers: { fixture: { medium: { model: "profile-medium", effort: "medium" } } } })).body;
  assert.equal((await call("POST", "/api/projects", { id: "alpha", name: "Alpha", repositoryIds: [repo.id] })).status, 201);
  assert.equal((await call("POST", "/api/projects", { id: "beta", name: "Beta", repositoryIds: [repo.id] })).status, 201);
  assert.equal((await call("PUT", "/api/scopes/project/alpha/settings", { revision: 0, set: { executionProfile: "no-such-profile" } })).status, 400);
  assert.equal((await call("PUT", "/api/scopes/project/alpha/settings", { revision: 0, set: { executionProfile: profile.id } })).status, 200);
  await app.close();

  // restart: a new controller over the same data directory
  p = await createPlatform({ dataDir: join(dir, "data"), reconcile: false, secretsKeyFile: join(dir, "key", "secrets.key") });
  ({ app, call } = await serve(p));
  try {
    const alpha = (await call("GET", "/api/effective-settings?projectId=alpha")).body.settings.executionProfile;
    const beta = (await call("GET", "/api/effective-settings?projectId=beta")).body.settings.executionProfile;
    assert.deepEqual([alpha.value, alpha.source, alpha.sourceId, alpha.inherited], [profile.id, "project", "alpha", undefined]);
    assert.deepEqual([beta.value, beta.source], [null, "seed"]);

    const make = async (projectId: string) => (await call("POST", "/api/initiatives", { title: `In ${projectId}`, objective: "Keep totals", repositoryIds: [repo.id],
      workflow: "feature", projectId, checks: { test: "node test.cjs" } })).body;
    const inAlpha = await make("alpha"), inBeta = await make("beta");
    const planA = (await call("POST", `/api/initiatives/${inAlpha.id}/plan`, {})).body;
    const planB = (await call("POST", `/api/initiatives/${inBeta.id}/plan`, {})).body;
    assert.deepEqual(planA.executionProfile, { id: profile.id, revision: 1, name: "Alpha fixture", harness: "fixture", integration: "auto", connectionId: connection.id,
      modelTiers: { fixture: { medium: { model: "profile-medium", effort: "medium" } } }, source: "project" });
    assert.ok(planA.packages.every((w: any) => w.spec.execution.preferredHarness === "fixture"));
    assert.equal((await call("GET", `/api/plans/${planA.id}`)).body.modelTiers["WP-01"].model, "profile-medium", "the plan view shows the profile's tier");
    assert.ok(!("executionProfile" in planB), "beta's plan carries no profile field at all");
    // the legacy digest: exactly the fields an approved plan was digested with before profiles existed
    const legacy = (plan: any) => digestOf({ id: plan.id, revision: plan.revision, initiativeId: plan.initiativeId, packages: plan.packages, design: plan.solutionDesign, conflicts: plan.conflicts });
    assert.equal(approvedPlanDigest(planB), legacy(planB));
    assert.notEqual(approvedPlanDigest(planA), legacy(planA), "a pinned profile is part of what is approved");

    // an explicit task choice beats the project, and is refused once the plan is approved
    const chosen = await call("POST", `/api/initiatives/${inBeta.id}/execution-profile`, { profileId: profile.id });
    assert.deepEqual([chosen.status, chosen.body.value, chosen.body.source], [200, profile.id, "task"]);
    assert.equal((await call("POST", `/api/initiatives/${inBeta.id}/execution-profile`, { profileId: null })).body.source, "seed");

    for (const plan of [planA, planB]) {
      p.store.mutate(() => { for (const w of p.store.state.plans[plan.id].packages) { w.spec.execution.preferredHarness = "fixture"; w.spec.execution.maxAttempts = 1;
        w.spec.execution.fixture = { stepDelayMs: 5, edits: [{ path: "notes.md", content: "checked\n" }] }; } });
      p.approvePlan(plan.id);
    }
    assert.equal((await call("POST", `/api/initiatives/${inAlpha.id}/execution-profile`, { profileId: null })).status, 409);
    await assert.rejects(p.engine.dispatch(planA.id, "WP-01", { harness: "opencode" }), /runs on execution profile Alpha fixture \(fixture\)\. Make a new plan/);

    // a later edit to the profile applies to new plans only: the approved plan keeps the tiers it pinned
    assert.equal((await call("PUT", `/api/execution-profiles/${profile.id}`, { revision: 1, modelTiers: { fixture: { medium: { model: "edited-later" } } } })).status, 200);
    const exA = await p.engine.dispatch(planA.id, "WP-01", {});
    const exB = await p.engine.dispatch(planB.id, "WP-01", { harness: "fixture" });
    await waitFor(() => terminal(exA) && terminal(exB), 90_000, 50);
    assert.deepEqual(exA.modelTier, { tier: "medium", model: "profile-medium", effort: "medium", source: "profile", sourceId: profile.id });
    assert.deepEqual([exB.modelTier?.model, exB.modelTier?.source], ["fixture-medium", "table"]);
    const readinessOf = (ex: ExecutionAttempt) => p.store.state.environments[ex.environmentId!].readiness.map(r => r.probe);
    assert.ok(readinessOf(exA).includes("model connection"));
    assert.ok(!readinessOf(exB).includes("model connection"), "a run with no profile has the same checks as before");
    for (const plan of [planA, planB]) assert.equal(approvedPlanDigest(p.store.state.plans[plan.id]), p.store.state.plans[plan.id].approvedDigest);
  } finally {
    await app.close();
  }
});

test("a profile that requires an integration the runner lacks blocks with a reason", { timeout: 60_000 }, async () => {
  const dir = join(DATA, "required");
  const p = await createPlatform({ dataDir: join(dir, "data"), reconcile: false, secretsKeyFile: keyFile() });
  const repo = await repoIn(p, dir, "money");
  const { app, call } = await serve(p);
  try {
    const profile = (await call("POST", "/api/execution-profiles", { name: "ACP only", harness: "fixture", integration: "fixture.acp" })).body;
    const task = (await call("POST", "/api/initiatives", { title: "ACP", objective: "ACP", repositoryIds: [repo.id], workflow: "feature", checks: { test: "node test.cjs" } })).body;
    assert.equal((await call("POST", `/api/initiatives/${task.id}/execution-profile`, { profileId: profile.id })).status, 200);
    const plan = (await call("POST", `/api/initiatives/${task.id}/plan`, {})).body;
    assert.equal(plan.executionProfile.integration, "fixture.acp");
    assert.equal(plan.executionProfile.connectionId, undefined, "no connection: the harness keeps its runner's credential");
    p.store.mutate(() => { for (const w of p.store.state.plans[plan.id].packages) w.spec.execution.maxAttempts = 1; });
    p.approvePlan(plan.id);
    const probes = p.store.state.runners[p.local.runnerId].integrationProbes ?? {};
    const ex = await p.engine.dispatch(plan.id, "WP-01", {});
    await waitFor(() => terminal(ex), 60_000, 50);
    if (probes["fixture.acp"]?.ok) assert.equal(ex.integration?.id, "fixture.acp", "the runner has it: the profile's integration is used");
    else assert.match(ex.error ?? "", /integration preflight failed for fixture\.acp/);
    assert.equal(ex.integration?.requested, "fixture.acp", "the profile's integration is required, not a preference");
  } finally {
    await app.close();
  }
});

// wave 2 merge: B3's scoped harnessIntegrations and B2's pinned profile both choose an integration; the plan's profile wins
test("a pinned profile that names an integration wins over the project's integration setting, and the attempt says so", { timeout: 120_000 }, async (t) => {
  const dir = join(DATA, "profile-over-scope");
  const p = await createPlatform({ dataDir: join(dir, "data"), reconcile: false, secretsKeyFile: keyFile() });
  const repo = await repoIn(p, dir, "money");
  const { app, call } = await serve(p);
  try {
    if (!p.store.state.runners[p.local.runnerId].integrationProbes?.["fixture.acp"]?.ok) return t.skip("the fixture's ACP probe does not pass on this runner");
    assert.equal((await call("POST", "/api/projects", { id: "cli-only", name: "CLI only", repositoryIds: [repo.id] })).status, 201);
    assert.equal((await call("PUT", "/api/scopes/project/cli-only/settings", { revision: 0, set: { harnessIntegrations: { fixture: { integration: "fixture.cli", protocol: "cli" } } } })).status, 200);
    const profile = (await call("POST", "/api/execution-profiles", { name: "ACP", harness: "fixture", integration: "fixture.acp" })).body;
    const run = async (profileId?: string) => {
      const task = (await call("POST", "/api/initiatives", { title: "T", objective: "T", repositoryIds: [repo.id], workflow: "feature", checks: { test: "node test.cjs" }, projectId: "cli-only" })).body;
      if (profileId) assert.equal((await call("POST", `/api/initiatives/${task.id}/execution-profile`, { profileId })).status, 200);
      const plan = (await call("POST", `/api/initiatives/${task.id}/plan`, {})).body;
      p.store.mutate(() => { for (const w of p.store.state.plans[plan.id].packages) {
        w.spec.scope = { writable: ["notes.txt"], protected: [] };
        w.spec.execution = { ...w.spec.execution, preferredHarness: "fixture", fallbackHarnesses: [], maxAttempts: 1, fixture: { stepDelayMs: 5, edits: [{ path: "notes.txt", content: "hi\n" }] } };
      } });
      p.approvePlan(plan.id);
      const ex = await p.engine.dispatch(plan.id, "WP-01", { harness: "fixture" });
      await waitFor(() => terminal(ex), 60_000, 50);
      return ex;
    };
    const scoped = await run();
    assert.ok(scoped.integration, `${scoped.state}: ${scoped.error}`);
    assert.deepEqual([scoped.integration?.id, scoped.integrationSetting], ["fixture.cli", { source: "project", sourceId: "cli-only" }]);
    const pinned = await run(profile.id);
    assert.deepEqual([pinned.integration?.id, pinned.integrationSetting], ["fixture.acp", { source: "profile", sourceId: profile.id }]);

    // a policy lock on harnessIntegrations holds against a profile: the run stops before any model turn, saying why
    const project = (await call("GET", "/api/scopes/project/cli-only/settings")).body;
    assert.equal((await call("PUT", "/api/scopes/project/cli-only/settings", { revision: project.revision, lock: { harnessIntegrations: "Fixture runs stay on the CLI" } })).status, 200);
    const refused = await run(profile.id);
    assert.equal(refused.state, "Failed");
    assert.match(refused.error ?? "", /execution profile ACP names fixture\.acp, but the project locks fixture to fixture\.cli over cli \(Fixture runs stay on the CLI\)/);
    assert.ok(!p.ledger.query({ executionId: refused.executionId }).some(e => e.eventType === "agent.execution.started"), "no model turn started");
    // a profile that names what the lock allows still runs
    const cli = (await call("POST", "/api/execution-profiles", { name: "CLI", harness: "fixture", integration: "fixture.cli" })).body;
    const allowed = await run(cli.id);
    assert.deepEqual([allowed.state, allowed.integration?.id, allowed.integrationSetting], ["Succeeded", "fixture.cli", { source: "profile", sourceId: cli.id }], allowed.error);
  } finally {
    await app.close();
  }
});
