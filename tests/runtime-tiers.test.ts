import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { createPlatform, type Platform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { checkedGit } from "../packages/common/fsutil.ts";
import { resolveTierAt, validateTierLayer } from "../packages/planning-engine/model-tiers.ts";
import { environmentFor, checkEnvironment } from "../packages/environment-factory/run-environments.ts";
import type { ExecutionAttempt, RunEnvironment } from "../packages/contracts/index.ts";
import { tierSourceWords } from "../apps/studio-web/src/tierWords.ts";

// Remediation item 7.7: a runner or an environment (a runtime, optionally one pool) carries model-tier defaults.

test("precedence: pinned on the package, then the runner, then the environment, then the tier table", () => {
  const stored = { fixture: { low: { model: "fixture-settings", effort: "low" } } };
  const runner = { source: "runner" as const, id: "builder-07", table: { fixture: { low: { model: "fixture-runner" } } } };
  const environment = { source: "environment" as const, id: "staging", table: { fixture: { low: { model: "fixture-env", effort: "medium" }, medium: { model: "fixture-env-medium" } } } };
  assert.deepEqual(resolveTierAt(stored, [runner, environment], "fixture", "low"), { model: "fixture-runner", source: "runner", sourceId: "builder-07" },
    "the runner's entry replaces the tier entirely, as a stored Settings row does");
  assert.deepEqual(resolveTierAt(stored, [runner, environment], "fixture", "medium"), { model: "fixture-env-medium", source: "environment", sourceId: "staging" },
    "a layer applies only to the tiers it names");
  assert.deepEqual(resolveTierAt(stored, [runner, environment], "fixture", "high"), { model: "fixture-large", effort: "high", source: "table" });
  assert.deepEqual(resolveTierAt(stored, [], "fixture", "low"), { model: "fixture-settings", effort: "low", source: "table" });
  assert.deepEqual(resolveTierAt(stored, [runner, environment], "fixture", "low", { model: "pinned-model" }), { model: "pinned-model", source: "package" },
    "a value pinned on the package wins over every default");
  assert.deepEqual(resolveTierAt(undefined, [runner], "opencode", "low").source, "table", "a harness the layer does not name falls through");
  assert.deepEqual(validateTierLayer({ fixture: { low: { model: "", effort: "" }, high: { model: "x-large" } } }), { fixture: { high: { model: "x-large" } } },
    "an empty tier in a layer means not set and is not stored");
  assert.throws(() => validateTierLayer({ claude: { low: { effort: "turbo" } } }), /effort must be/);
  assert.equal(tierSourceWords({ tier: "low", source: "runner", sourceId: "builder-07" }), "defaults of runner builder-07");
  assert.equal(tierSourceWords({ tier: "low", source: "project", sourceId: "side" }), "defaults of project side");
});

test("a step lands in the environment for its runtime and pool, else the one for its runtime alone", () => {
  const env = (id: string, runtime: RunEnvironment["runtime"], pool?: string): RunEnvironment => ({ id, name: id, runtime, pool, createdAt: "", createdBy: "t" });
  const all = [env("remote-any", "remote"), env("gpu", "remote", "gpu-farm"), env("local", "native")];
  assert.equal(environmentFor(all, "remote", "gpu-farm")?.id, "gpu");
  assert.equal(environmentFor(all, "remote", "build-farm")?.id, "remote-any");
  assert.equal(environmentFor(all, "native", "local")?.id, "local");
  assert.equal(environmentFor(all, "docker", "local"), undefined);
  assert.throws(() => checkEnvironment({ id: "gpu-2", name: "GPU two", runtime: "remote", pool: "gpu-farm" }, all), /already covers remote in pool gpu-farm/);
  assert.throws(() => checkEnvironment({ id: "Bad Id", name: "x", runtime: "remote" }, all), /short id/);
  assert.throws(() => checkEnvironment({ id: "k8s", name: "x", runtime: "kubernetes" }, all), /runtime must be one of/);
});

async function setup(name: string) {
  const p = await createPlatform({ dataDir: DATA, reconcile: false, secretsKeyFile: join(mkdtempSync(join(tmpdir(), "devstudio-key-")), "secrets.key") });
  const path = join(DATA, name);
  mkdirSync(path);
  writeFileSync(join(path, "package.json"), JSON.stringify({ name, scripts: { test: "node -e 0" } }));
  await checkedGit(path, "init", "-q", "-b", "main");
  await checkedGit(path, "add", "-A");
  await checkedGit(path, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "baseline");
  const repo = await p.registerRepository(path, name);
  await p.inspectRepository(repo.id);
  return { p, repo };
}
const terminal = (e: ExecutionAttempt) => ["Succeeded", "Failed", "Cancelled"].includes(e.state);

async function runStep(p: Platform, repoId: string, level: "low" | "medium" | "high", pin?: string) {
  const ini = await p.createInitiative(`Tier ${level}`, "Change something", [repoId], "feature");
  const plan = await p.planInitiative(ini.id);
  const work = plan.packages[0];
  work.spec.execution.preferredHarness = "fixture"; work.spec.execution.fallbackHarnesses = ["fixture"]; work.spec.execution.maxAttempts = 1;
  work.spec.execution.fixture = { stepDelayMs: 5, edits: [{ path: `notes-${level}.md`, content: "noted\n" }] };
  if (pin) work.spec.execution.model = pin;
  p.setComplexity(plan.id, work.metadata.id, level, "test rating");
  p.approvePlan(plan.id);
  const ex = await p.engine.dispatch(plan.id, work.metadata.id, { harness: "fixture" });
  await waitFor(() => terminal(ex), 60_000, 50);
  const line = p.ledger.query({ executionId: ex.executionId }).find(e => e.eventType === "agent.message" && /fixture session/.test((e.payload as any).text));
  return { ex, session: (line?.payload as any)?.text as string | undefined };
}

test("runner and environment defaults reach the harness and the attempt records which one applied", { timeout: 180_000 }, async () => {
  const { p, repo } = await setup("tiers-at");
  const app = Fastify();
  await registerRoutes(app, p);
  const runnerId = p.local.runnerId;

  // an environment for this machine's processes, with defaults for low and medium; the runner overrides low only
  const saved = await app.inject({ method: "PUT", url: "/api/settings/environments/workstation", payload: { name: "Workstation", runtime: "native",
    modelTiers: { fixture: { low: { model: "fixture-env-small", effort: "low" }, medium: { model: "fixture-env-medium", effort: "medium" } } } } });
  assert.equal(saved.statusCode, 200, saved.body);
  const runnerTiers = await app.inject({ method: "PUT", url: `/api/settings/runners/${runnerId}/model-tiers`, payload: { table: { fixture: { low: { model: "fixture-runner-tiny" } } } } });
  assert.equal(runnerTiers.statusCode, 200, runnerTiers.body);
  const refused = await app.inject({ method: "PUT", url: `/api/settings/runners/${runnerId}/model-tiers`, payload: { table: { fixture: { low: { effort: "turbo" } } } } });
  assert.equal(refused.statusCode, 400);
  const view = (await app.inject({ method: "GET", url: "/api/settings/environments" })).json<any>();
  assert.deepEqual(view.runners.find((r: any) => r.runnerId === runnerId).modelTiers, { fixture: { low: { model: "fixture-runner-tiny" } } });

  const low = await runStep(p, repo.id, "low");
  assert.equal(low.ex.state, "Succeeded", low.ex.error);
  assert.deepEqual(low.ex.placement, { runnerId, runtime: "native", poolId: "local", environmentId: "workstation" });
  assert.deepEqual(low.ex.modelTier, { tier: "low", model: "fixture-runner-tiny", source: "runner", sourceId: runnerId });
  assert.equal(low.session, "fixture session (model fixture-runner-tiny)", "the runner's model reached the command line");
  const started = p.ledger.query({ executionId: low.ex.executionId }).find(e => e.eventType === "agent.execution.started")!;
  assert.equal((started.payload as any).tierSource, "runner");

  const medium = await runStep(p, repo.id, "medium");
  assert.deepEqual(medium.ex.modelTier, { tier: "medium", model: "fixture-env-medium", effort: "medium", source: "environment", sourceId: "workstation" });
  assert.equal(medium.session, "fixture session (model fixture-env-medium, effort medium)");

  const high = await runStep(p, repo.id, "high");
  assert.deepEqual(high.ex.modelTier, { tier: "high", model: "fixture-large", effort: "high", source: "table" }, "no default for high: the global table applies");

  const pinned = await runStep(p, repo.id, "low", "fixture-pinned");
  assert.deepEqual(pinned.ex.modelTier, { tier: "low", model: "fixture-pinned", source: "package" }, "a model pinned on the plan beats the runner's default");

  // removing the environment drops its defaults; the runner's own stay
  assert.equal((await app.inject({ method: "DELETE", url: "/api/settings/environments/workstation" })).statusCode, 200);
  const after = await runStep(p, repo.id, "medium");
  assert.equal(after.ex.placement?.environmentId, undefined);
  assert.equal(after.ex.modelTier?.source, "table");
  await app.close();
});
