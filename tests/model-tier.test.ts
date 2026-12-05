import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Fastify from "fastify";
import { createPlatform, type Platform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { checkedGit } from "../packages/common/fsutil.ts";
import { approvedPlanDigest } from "../packages/planning-engine/supervisor.ts";
import { ModelSupervisor } from "../packages/planning-engine/model-supervisor.ts";
import { checkComplexity, validateProposal } from "../packages/planning-engine/plan-validation.ts";
import {
  DEFAULT_MODEL_TIERS, effectiveTierTable, resolveTier, retryDecision, tierAbove, validateTierTable,
} from "../packages/planning-engine/model-tiers.ts";
import { claudeAdapter, claudeTierArgs } from "../adapters/harness-claude/index.ts";
import { piAdapter } from "../adapters/harness-pi/index.ts";
import { codexAdapter, codexTierArgs } from "../adapters/harness-codex/index.ts";
import { fixtureAdapter } from "../adapters/harness-fixture/index.ts";
import type { AgentContextBundle, ExecutionAttempt, RuntimeHandle, WorkPackage } from "../packages/contracts/index.ts";

// ───────── 1. the planner rates each package ─────────

const PATHS = ["package.json", "src/greeting.js", "test/greeting.test.js"];
const pkg = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: `Title ${id}`, objective: `Do ${id}`, writable: [`src/${id.toLowerCase()}.js`], dependsOn: [], ...extra });

test("the planner's complexity is validated: three levels, a one-line reason, medium when it is missing", () => {
  const checked = validateProposal({ packages: [
    pkg("WP-01", { complexity: "low", complexityReason: "  one constant\n and its test " }),
    pkg("WP-02", { complexity: "HIGH", complexityReason: "concurrency" }),
    pkg("WP-03"),
  ] }, { paths: PATHS });
  assert.ok(checked.ok, checked.ok ? "" : checked.reason);
  if (!checked.ok) return;
  assert.deepEqual(checked.proposal.packages.map(p => p.complexity), [
    { level: "low", reason: "one constant and its test", source: "planner" },
    { level: "high", reason: "concurrency", source: "planner" },
    { level: "medium", reason: "The planner did not rate this step; treated as medium.", source: "planner" },
  ]);
  const bad = validateProposal({ packages: [pkg("WP-01", { complexity: "extreme" })] }, { paths: PATHS });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.reason, /WP-01 has an unknown complexity .*low, medium or high/);
  assert.ok("reason" in checkComplexity("low", 42));
  assert.equal((checkComplexity("medium", "x".repeat(500)) as any).value.reason.length, 200, "a long reason is clipped to one line");
});

async function platformWithRepo(name: string, files: Record<string, string>) {
  const p = await createPlatform({ dataDir: DATA, reconcile: false });
  const path = join(DATA, name);
  mkdirSync(path);
  for (const [file, content] of Object.entries(files)) { mkdirSync(dirname(join(path, file)), { recursive: true }); writeFileSync(join(path, file), content); }
  await checkedGit(path, "init", "-q", "-b", "main");
  await checkedGit(path, "add", "-A");
  await checkedGit(path, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "baseline");
  const repo = await p.registerRepository(path, name);
  await p.inspectRepository(repo.id);
  return { p, repo };
}

test("the model planner carries each rating onto its package; the standard plan defaults to medium", async () => {
  const { p, repo } = await platformWithRepo("rated", { "package.json": '{"name":"rated","scripts":{"test":"node --test"}}', "src/greeting.js": "exports.hi = () => 'hi';\n", "test/greeting.test.js": "" });
  const ini = await p.createInitiative("Utilities", "Add helpers", [repo.id], "feature");
  const heuristic = await p.planInitiative(ini.id);
  assert.deepEqual(heuristic.packages[0].spec.complexity, { level: "medium", reason: "Not rated: the standard plan treats every step as medium.", source: "default" });
  const snapshot = await p.snapshotRepository(repo.id);
  const proposer = { propose: async () => ({ via: "fake", raw: JSON.stringify({ packages: [
    pkg("WP-01", { writable: ["src/retry.js"], complexity: "low", complexityReason: "small helper" }),
    pkg("WP-02", { writable: ["src/limiter.js"], complexity: "high", complexityReason: "timing logic" }),
  ] }) }) };
  const planned = await new ModelSupervisor(p.supervisor, proposer).plan({ initiative: { ...ini, decompose: true },
    repos: [{ repo, profile: snapshot.profile ?? p.store.state.profiles[repo.id], snapshot }], availability: await p.harnessAvailability() });
  assert.deepEqual(planned.packages.map(w => [w.metadata.id, w.spec.complexity?.level, w.spec.complexity?.reason]), [["WP-01", "low", "small helper"], ["WP-02", "high", "timing logic"]]);
});

// ───────── 2. the tier table ─────────

test("the tier table: defaults leave medium on the CLI default, Settings overrides per tier, and bad entries are refused", () => {
  for (const harness of ["claude", "codex", "pi", "opencode"] as const) assert.deepEqual(DEFAULT_MODEL_TIERS[harness].medium, {}, `${harness} medium behaves as before tiers`);
  const stored = validateTierTable({ claude: { high: { model: "claude-opus-4-1", effort: "max" }, low: { model: "", effort: "" } }, pi: { low: { model: "anthropic/claude-haiku" } } });
  assert.deepEqual(stored.claude, { high: { model: "claude-opus-4-1", effort: "max" }, low: {} }, "empty strings mean the default");
  const table = effectiveTierTable(stored);
  assert.deepEqual(table.claude.high, { model: "claude-opus-4-1", effort: "max" });
  assert.deepEqual(table.claude.low, {}, "a stored tier replaces the default for that tier");
  assert.deepEqual(table.codex, DEFAULT_MODEL_TIERS.codex, "untouched harnesses keep the defaults");
  assert.throws(() => validateTierTable({ claude: { high: { effort: "turbo" } } }), /effort must be one of low, medium, high, xhigh, max/);
  assert.throws(() => validateTierTable({ claude: { high: { model: "opus; rm -rf /" } } }), /is not a model name/);
  assert.throws(() => validateTierTable({ opencode: { high: { model: "x" } } }), /opencode takes no model setting/);
  assert.throws(() => validateTierTable({ gemini: {} }), /Unknown harness/);
  assert.throws(() => validateTierTable({ claude: { extreme: {} } }), /unknown tier extreme/);
  assert.throws(() => validateTierTable({ claude: { low: { model: "haiku", temperature: 1 } } }), /only model and effort/);
});

test("resolving a tier: values pinned on the plan win, and a harness without the flags ignores the tier and says so", () => {
  const table = effectiveTierTable();
  assert.deepEqual(resolveTier(table, "claude", "high"), { model: "opus", effort: "high" });
  assert.deepEqual(resolveTier(table, "claude", "high", { model: "sonnet" }), { model: "sonnet", effort: "high" });
  assert.deepEqual(resolveTier(table, "claude", "medium"), {});
  assert.match(resolveTier(table, "opencode", "high").ignored!, /opencode takes no model or effort setting/);
  const odd = resolveTier(table, "pi", "high", { effort: "max" });
  assert.deepEqual(odd, { effort: "max" });
  assert.match(resolveTier(table, "codex", "high", { effort: "max" }).ignored!, /codex cannot take effort max/);
  assert.equal(tierAbove("low"), "medium"); assert.equal(tierAbove("high"), undefined);
});

// ───────── 3. adapters put the tier on the command line ─────────

const contextWith = (execution: Partial<WorkPackage["spec"]["execution"]>) => ({ workPackage: { metadata: { id: "WP-01" },
  spec: { output: "change", verifyCommand: "npm test", execution: { preferredHarness: "claude", fallbackHarnesses: [], maxAttempts: 1, timeoutMinutes: 5, ...execution } } } }) as unknown as AgentContextBundle;
const runtime = { runtime: "native", workspacePath: "/w", env: { HOME: "/w/home" } } as unknown as RuntimeHandle;
const argsOf = (adapter: any, context: AgentContextBundle) => adapter.cfg.buildArgs("PROMPT", "/w", runtime, context) as string[];
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("Claude, Pi and Codex receive the model and effort on their command lines, and nothing when the tier is the default", async () => {
  const tiered = contextWith({ model: "opus", effort: "high" });
  const claude = argsOf(claudeAdapter(), tiered);
  assert.equal(after(claude, "--model"), "opus"); assert.equal(after(claude, "--effort"), "high");
  assert.ok(claude.indexOf("--model") < claude.indexOf("--permission-mode"), "tier flags precede the tool policy");
  const pi = argsOf(piAdapter(), tiered);
  assert.equal(after(pi, "--model"), "opus"); assert.equal(after(pi, "--thinking"), "high");
  assert.ok(pi.indexOf("--thinking") < pi.indexOf("-p"), "flags come before the prompt");
  const codex = argsOf(codexAdapter(), tiered);
  assert.equal(codex[0], "exec");
  assert.deepEqual(codex.slice(2, 6), ["-c", 'model="opus"', "-c", 'model_reasoning_effort="high"']);
  assert.deepEqual(codexTierArgs(contextWith({ effort: "low" })), ["-c", 'model_reasoning_effort="low"'], "App Server gets the same config keys");
  for (const adapter of [claudeAdapter(), piAdapter(), codexAdapter()]) {
    const plain = argsOf(adapter, contextWith({}));
    assert.ok(!plain.some(a => ["--model", "--effort", "--thinking"].includes(a) || a.startsWith("model")), "no tier, no flags");
  }
  assert.deepEqual(claudeTierArgs(undefined), []);
  // dispatch renders the brief once and ships it in the bundle; prepare() takes the launch prompt from there
  const rendered = { ...contextWith({ model: "fixture-large", effort: "high" }), renderedBrief: { launchPrompt: "LAUNCH" } } as unknown as AgentContextBundle;
  const fixture = await fixtureAdapter().prepare(rendered, runtime);
  assert.equal(fixture.args[1], "LAUNCH");
  const viaPrepare = await claudeAdapter().prepare(rendered, runtime);
  assert.equal(after(viaPrepare.args, "-p"), "LAUNCH"); assert.equal(after(viaPrepare.args, "--model"), "fixture-large", "the tier survives the rendered-brief path");
  assert.deepEqual(fixture.args.slice(-4), ["--model", "fixture-large", "--effort", "high"], "after the launch prompt");
});

// ───────── 4. and 5a. retries: one tier up first, then another harness with fresh consent ─────────

test("retry decision: a failed verification climbs one tier on the same harness once, then switches harness", () => {
  const base = { chain: ["claude" as const, "codex" as const], switchHarness: true, defaultNetwork: "restricted", runnerId: "local" };
  const first = retryDecision({ ...base, harness: "claude", verificationFailed: true, tier: "low", escalatedBefore: false, network: "approved-registry" });
  assert.deepEqual([first.harness, first.tier, first.escalated, first.network], ["claude", "medium", true, "approved-registry"], "same harness keeps its consent");
  const second = retryDecision({ ...base, harness: "claude", verificationFailed: true, tier: "medium", escalatedBefore: true, network: "approved-registry" });
  assert.deepEqual([second.harness, second.tier, second.escalated], ["codex", "medium", false]);
  assert.equal(second.network, undefined, "a harness switch drops the earlier network consent");
  assert.equal(second.runnerId, "local");
  assert.match(second.note, /needs your confirmation again/);
  const top = retryDecision({ ...base, harness: "claude", verificationFailed: true, tier: "high", escalatedBefore: false });
  assert.equal(top.harness, "codex", "nothing above high: switch straight away");
  const crash = retryDecision({ ...base, harness: "claude", verificationFailed: false, tier: "low", escalatedBefore: false, network: "restricted" });
  assert.deepEqual([crash.harness, crash.escalated, crash.network], ["codex", false, "restricted"], "the default network is not a consent and stays");
});

const failingRepo = {
  "money.js": "exports.total = (a, b) => a - b;\n",
  "test.cjs": "const { total } = require('./money.js'); if (total(4, 3) !== 7) throw Error('wrong-total');\n",
};
const terminal = (e: ExecutionAttempt) => ["Succeeded", "Failed", "Cancelled"].includes(e.state);
const attemptsOf = (p: Platform, planId: string) => Object.values(p.store.state.executions).filter(e => e.planId === planId).sort((a, b) => a.attempt - b.attempt);

async function failingPlan(name: string, level: "low" | "medium" | "high", fallback: "fixture" | "opencode", maxAttempts: number) {
  const { p, repo } = await platformWithRepo(name, failingRepo);
  const ini = await p.createInitiative("Fix total", "Repair the total calculation", [repo.id], "feature", { test: "node test.cjs" });
  const plan = await p.planInitiative(ini.id);
  const work = plan.packages[0];
  work.spec.execution.preferredHarness = "fixture";
  work.spec.execution.fallbackHarnesses = [fallback];
  work.spec.execution.maxAttempts = maxAttempts;
  // the agent edits a file but never fixes the bug, so every verification fails
  work.spec.execution.fixture = { stepDelayMs: 5, edits: [{ path: "notes.md", content: "looked at it\n" }] };
  p.setComplexity(plan.id, work.metadata.id, level, "test rating");
  p.approvePlan(plan.id);
  return { p, plan };
}

test("a forced failure with the fixture harness escalates one tier before switching harness, and the session line shows the model", { timeout: 120_000 }, async () => {
  const { p, plan } = await failingPlan("escalate", "low", "opencode", 3);
  await p.engine.dispatch(plan.id, "WP-01", { harness: "fixture" });
  await waitFor(() => { const all = attemptsOf(p, plan.id); return all.length === 3 && all.every(terminal); }, 90_000, 50);
  const [first, second, third] = attemptsOf(p, plan.id);
  assert.equal(first.harness, "fixture");
  assert.deepEqual(first.modelTier, { tier: "low", model: "fixture-small", effort: "low", source: "table" });
  assert.equal(second.harness, "fixture", "the retry stays on the same harness");
  assert.deepEqual(second.modelTier, { tier: "medium", model: "fixture-medium", effort: "medium", escalated: true, source: "table" }, "one tier up");
  assert.equal(second.dispatchOptions?.tier, "medium");
  assert.ok(first.promptRefs?.length, "the first attempt recorded its prompt revisions");
  assert.deepEqual(second.promptRefs, first.promptRefs, "the tier-up retry reuses the prompt revisions of the attempt it continues");
  assert.equal(third.harness, "opencode", "only then does it switch harness");
  assert.equal(third.modelTier?.tier, "medium");
  assert.ok(!third.modelTier?.escalated, "it escalates once, not again");
  assert.match(third.modelTier?.ignored ?? "", /opencode takes no model or effort setting/, "the run records that the harness ignored the tier");
  const started = p.ledger.query({ executionId: second.executionId }).filter(e => e.eventType === "agent.execution.started");
  assert.deepEqual((started[0]?.payload as any)?.model, "fixture-medium");
  const sessionLine = p.ledger.query({ executionId: second.executionId }).find(e => e.eventType === "agent.message" && /fixture session/.test((e.payload as any).text));
  assert.equal((sessionLine?.payload as any)?.text, "fixture session (model fixture-medium, effort medium)", "the model reached the harness command line");
  assert.equal(approvedPlanDigest(p.store.state.plans[plan.id]), p.store.state.plans[plan.id].approvedDigest, "per-attempt tiers never change the approved plan");
});

test("an automatic retry that switches harness needs fresh network consent", { timeout: 120_000 }, async () => {
  const { p, plan } = await failingPlan("consent", "high", "opencode", 2);
  const first = await p.engine.dispatch(plan.id, "WP-01", { harness: "fixture", network: "approved-registry" });
  await waitFor(() => { const all = attemptsOf(p, plan.id); return all.length === 2 && all.every(terminal); }, 90_000, 50);
  const second = attemptsOf(p, plan.id)[1];
  assert.equal(first.dispatchOptions?.network, "approved-registry");
  assert.equal(second.harness, "opencode", "high has no tier above, so it switches straight away");
  assert.equal(second.dispatchOptions?.network, undefined, "the earlier consent is not carried to the new agent");
  const consents = p.ledger.query({ initiativeId: plan.initiativeId }).filter(e => e.eventType === "policy.network.consent");
  assert.deepEqual(consents.map(e => e.executionId), [first.executionId], "consent is recorded once, for the attempt a person approved");
  const env = p.store.state.environments[second.environmentId!];
  assert.equal(env?.compiled?.logicalPlan?.security.network, p.factory.policy.defaultNetwork, "the new attempt asks for the default network again");
  // where the default network cannot be enforced (this machine without Docker) the attempt blocks with its normal remedy
  if (second.blocked) assert.ok(second.blocked.reasons.length, "a blocked retry says why, so a person decides again");
  const sameHarness = await failingPlan("consent-same", "high", "fixture", 2);
  await sameHarness.p.engine.dispatch(sameHarness.plan.id, "WP-01", { harness: "fixture", network: "approved-registry" });
  await waitFor(() => { const all = attemptsOf(sameHarness.p, sameHarness.plan.id); return all.length === 2 && all.every(terminal); }, 90_000, 50);
  assert.equal(attemptsOf(sameHarness.p, sameHarness.plan.id)[1].dispatchOptions?.network, "approved-registry", "a retry on the same agent keeps the consent");
});

// ───────── 2 and 5. Settings and the plan view, over HTTP ─────────

test("the tier is editable before approval only, Settings stores the table on the server, and the next run uses it", { timeout: 120_000 }, async () => {
  const { p, repo } = await platformWithRepo("routes", { "package.json": '{"name":"routes","scripts":{"test":"node -e 0"}}' });
  const app = Fastify();
  await registerRoutes(app, p);
  const ini = await p.createInitiative("Tune", "Change something", [repo.id], "feature");
  const plan = await p.planInitiative(ini.id);
  const work = plan.packages[0];
  work.spec.execution.preferredHarness = "fixture"; work.spec.execution.fallbackHarnesses = ["fixture"]; work.spec.execution.maxAttempts = 1;
  work.spec.execution.fixture = { stepDelayMs: 5, edits: [] };

  const view = (await app.inject({ method: "GET", url: `/api/plans/${plan.id}` })).json<any>();
  assert.deepEqual(view.modelTiers["WP-01"], { harness: "fixture", model: "fixture-medium", effort: "medium" });
  const bad = await app.inject({ method: "POST", url: `/api/plans/${plan.id}/packages/WP-01/complexity`, payload: { level: "huge" } });
  assert.notEqual(bad.statusCode, 200);
  const changed = await app.inject({ method: "POST", url: `/api/plans/${plan.id}/packages/WP-01/complexity`, payload: { level: "high" } });
  assert.equal(changed.statusCode, 200, changed.body);
  assert.deepEqual(changed.json<any>().packages[0].spec.complexity, { level: "high", reason: "Changed from medium to high by studio-user.", source: "person" });
  assert.equal(changed.json<any>().modelTiers["WP-01"].model, "fixture-large");

  const table = await app.inject({ method: "GET", url: "/api/settings/model-tiers" });
  assert.deepEqual(table.json<any>().effective.claude, DEFAULT_MODEL_TIERS.claude);
  const refused = await app.inject({ method: "PUT", url: "/api/settings/model-tiers", payload: { table: { claude: { high: { effort: "turbo" } } } } });
  assert.notEqual(refused.statusCode, 200);
  const saved = await app.inject({ method: "PUT", url: "/api/settings/model-tiers", payload: { table: { fixture: { high: { model: "fixture-tuned", effort: "high" } } } } });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(p.store.state.settings.modelTiers, { fixture: { high: { model: "fixture-tuned", effort: "high" } } }, "stored on the server");

  p.approvePlan(plan.id);
  const locked = await app.inject({ method: "POST", url: `/api/plans/${plan.id}/packages/WP-01/complexity`, payload: { level: "low" } });
  assert.notEqual(locked.statusCode, 200);
  assert.match(locked.body, /chosen before the plan is approved/);
  const ex = await p.engine.dispatch(plan.id, "WP-01", { harness: "fixture" });
  await waitFor(() => terminal(ex), 60_000, 50);
  assert.deepEqual(ex.modelTier, { tier: "high", model: "fixture-tuned", effort: "high", source: "table" });
  const reset = await app.inject({ method: "PUT", url: "/api/settings/model-tiers", payload: { table: null } });
  assert.deepEqual(reset.json<any>().stored, {});
  await app.close();
});
