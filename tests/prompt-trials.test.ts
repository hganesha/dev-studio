import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Fastify from "fastify";
import { ROOT } from "../packages/common/fsutil.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import type { PlanProposer, PlanProposerInput } from "../packages/planning-engine/plan-proposer.ts";
import { PromptRegistry } from "../packages/prompts/index.ts";
import type { ExecutionAttempt, ExecutionEvidence } from "../packages/contracts/index.ts";

/**
 * Phase 5 of docs/prompt-plan.md: trying the planning prompt on a task without making a plan, re-planning one task with two
 * named variants, picking a brief variant at dispatch, and exporting a revision as the git seed.
 */

const human = { type: "human" as const, identity: "prompt-tester" };
const finished = (ex: ExecutionAttempt) => ["Succeeded", "Failed", "Cancelled"].includes(ex.state);
const split = (n: number) => JSON.stringify({ rationale: `split into ${n}`, packages: Array.from({ length: n }, (_, i) => ({
  id: `WP-0${i + 1}`, title: `Part ${i + 1}`, objective: `Do part ${i + 1}.`, writable: [i === 0 ? "src/greeting.js" : `src/part${i + 1}.js`],
  dependsOn: i ? ["WP-01"] : [] })) });

/** A stand-in for the planning model: one step when the prompt asks for fewer steps, two otherwise, and nonsense on request. */
class FixtureProposer implements PlanProposer {
  sent: string[] = [];
  async propose(input: PlanProposerInput) {
    this.sent.push(input.prompt);
    if (input.prompt.includes("REPLY WITH NONSENSE")) return { raw: "I would rather not plan today.", via: "fixture-proposer" };
    return { raw: split(input.prompt.includes("Prefer one step.") ? 1 : 2), via: "fixture-proposer" };
  }
}

async function setup(name: string) {
  const proposer = new FixtureProposer();
  const studio = await createPlatform({ dataDir: join(DATA, name), reconcile: false, planProposer: proposer });
  const app = Fastify();
  await registerRoutes(app, studio);
  const [repo] = await studio.bootstrapFixtures(["node-service"]);
  const task = await studio.createInitiative("Greeting parts", "Fix greeting for empty names and add a farewell", [repo.id], "feature", undefined, undefined, undefined, undefined, true);
  const call = async (method: "GET" | "POST" | "PUT", url: string, payload?: object) => {
    const res = await app.inject({ method, url, payload });
    return { status: res.statusCode, body: res.json() };
  };
  return { studio, app, proposer, task, repo, call };
}

const seedBody = (studio: Awaited<ReturnType<typeof createPlatform>>) => studio.prompts.resolve("planning.decompose").body;
const withRule = (body: string, rule: string) => body.replace("Rules:\n", `Rules:\n- ${rule}\n`);

test("a trial with the fixture proposer shows the validation outcome without creating a plan", async () => {
  const { studio, app, proposer, task, call } = await setup("prompt-trial");
  const plansBefore = Object.keys(studio.store.state.plans).length;
  const draft = withRule(seedBody(studio), "Prefer one step.");

  const accepted = await call("POST", "/api/prompts/planning.decompose/trial", { initiativeId: task.id, body: draft });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.ok, true);
  assert.equal(accepted.body.revision, -1, "an unsaved draft has no revision");
  assert.equal(accepted.body.via, "fixture-proposer");
  assert.deepEqual(accepted.body.packages.map((p: any) => p.spec.title), ["Part 1"]);
  assert.deepEqual(accepted.body.layers, [["WP-01"]]);
  assert.equal(accepted.body.prompt, proposer.sent.at(-1), "the trial shows exactly what was sent");
  assert.match(accepted.body.prompt, /- Prefer one step\.\n/);
  assert.equal(accepted.body.reply, split(1));

  // the same task rendered in the preview ("From a real task…") is the prompt the trial sent
  const preview = await call("POST", "/api/prompts/planning.decompose/render", { body: draft, initiativeId: task.id });
  assert.equal(preview.body.text, accepted.body.prompt);

  // a reply that fails validation comes back as a rejection with its reason
  const rejected = await call("POST", "/api/prompts/planning.decompose/trial", { initiativeId: task.id, body: withRule(seedBody(studio), "REPLY WITH NONSENSE") });
  assert.equal(rejected.body.ok, false);
  assert.equal(rejected.body.failure, "rejected");
  assert.ok(rejected.body.reason, "a rejection says why");
  assert.equal(rejected.body.reply, "I would rather not plan today.");
  assert.deepEqual(rejected.body.packages, []);

  // the saved and active revisions can be tried too; two packages in two layers by default
  const active = await call("POST", "/api/prompts/planning.decompose/trial", { initiativeId: task.id });
  assert.equal(active.body.ok, true);
  assert.equal(active.body.revision, 0);
  assert.deepEqual(active.body.layers, [["WP-01"], ["WP-02"]]);

  // a draft that drops the output contract is refused before any model call
  const sentBefore = proposer.sent.length;
  const broken = await call("POST", "/api/prompts/planning.decompose/trial", { initiativeId: task.id, body: seedBody(studio).replace("{{> planning.output-contract}}", "") });
  assert.equal(broken.status, 400);
  assert.ok(broken.body.problems.some((p: string) => /planning\.output-contract/.test(p)));
  assert.equal(proposer.sent.length, sentBefore);

  // nothing was planned: no plan, the task untouched, but each trial is on the ledger
  assert.equal(Object.keys(studio.store.state.plans).length, plansBefore);
  assert.equal(studio.store.state.initiatives[task.id].planId, undefined);
  assert.equal(studio.store.state.initiatives[task.id].status, "draft");
  const trials = studio.ledger.query({ type: "prompt.trial.ran" });
  assert.deepEqual(trials.map(e => (e.payload as any).ok), [true, false, true]);
  assert.equal((await call("POST", "/api/prompts/dispatch.task-brief/trial", { initiativeId: task.id })).status, 400, "only the planning prompt is tried on a task");
  assert.equal((await call("POST", "/api/prompts/planning.decompose/trial", {})).status, 400, "a trial needs a task");
  await app.close();
});

test("one task re-planned with two variants keeps both plan revisions with their prompt refs", async () => {
  const { studio, app, task, call } = await setup("prompt-variants");
  const one = studio.prompts.save("planning.decompose", { body: withRule(seedBody(studio), "Prefer one step."), note: "one step" }, human);
  const two = studio.prompts.save("planning.decompose", { body: withRule(seedBody(studio), "Prefer small steps."), note: "small steps" }, human);
  assert.equal((await call("PUT", "/api/prompts/planning.decompose/variants/one-step", { revision: one.revision })).status, 200);
  assert.equal((await call("PUT", "/api/prompts/planning.decompose/variants/small-steps", { revision: two.revision })).status, 200);

  const first = await call("POST", `/api/initiatives/${task.id}/plan`, { planningVariant: "one-step" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await call("POST", `/api/initiatives/${task.id}/plan`, { planningVariant: "small-steps" });
  assert.equal(first.body.promptVariant, "one-step");
  assert.deepEqual(first.body.promptRefs[0], { id: "planning.decompose", revision: one.revision, digest: one.digest });
  assert.equal(second.body.promptVariant, "small-steps");
  assert.deepEqual(second.body.promptRefs[0], { id: "planning.decompose", revision: two.revision, digest: two.digest });
  assert.equal(studio.prompts.activeRevision("planning.decompose"), 0, "a variant is used for that plan only; nothing was activated");

  const revisions = (await call("GET", `/api/initiatives/${task.id}/plan-revisions`)).body;
  assert.deepEqual(revisions.map((p: any) => [p.revision, p.promptVariant, p.promptRefs[0].revision, p.packages.length, p.layers]),
    [[1, "one-step", one.revision, 1, 1], [2, "small-steps", two.revision, 2, 2]]);
  const usage = (await call("GET", "/api/prompts/planning.decompose/usage")).body.usage;
  assert.deepEqual(usage[one.revision].plans, [first.body.id]);
  assert.deepEqual(usage[two.revision].plans, [second.body.id]);

  assert.match((await call("POST", `/api/initiatives/${task.id}/plan`, { planningVariant: "nope" })).body.error, /no variant "nope"/);
  const plain = await studio.createInitiative("Not split", "Fix greeting", [task.repositoryIds[0]], "feature");
  assert.match((await call("POST", `/api/initiatives/${plain.id}/plan`, { planningVariant: "one-step" })).body.error, /broken into steps/);
  await app.close();
});

test("a brief variant chosen at dispatch is the brief the agent gets, and the run records it", async () => {
  const { studio, app, call, repo } = await setup("prompt-brief-variant");
  const brief = studio.prompts.resolve("dispatch.task-brief").body.replace("## Objective\n{{objective}}", "## Objective\n{{objective}}\n\nVARIANT WORDING: keep the change small.");
  const saved = studio.prompts.save("dispatch.task-brief", { body: brief, note: "smaller changes" }, human);
  studio.prompts.setVariant("dispatch.task-brief", "small", saved.revision, human);
  const task = await studio.createInitiative("Demo", "Run the conformance demo", [repo.id], "demo");
  const plan = await studio.planInitiative(task.id);
  studio.approvePlan(plan.id);
  const started = (await call("POST", `/api/plans/${plan.id}/dispatch-ready`, { harness: "fixture", briefVariant: "small" })).body as ExecutionAttempt[];
  assert.ok(started.length > 0 && started.every(ex => ex.executionId), JSON.stringify(started));
  const ex = studio.store.state.executions[started[0].executionId];
  await waitFor(() => finished(ex), 60_000, 50);
  assert.equal(ex.state, "Succeeded", ex.error);
  assert.deepEqual([ex.dispatchOptions?.briefVariant, ex.dispatchOptions?.briefRevision], ["small", saved.revision]);
  assert.equal(ex.promptRefs!.find(r => r.id === "dispatch.task-brief")!.revision, saved.revision);
  const task_md = readFileSync(join(studio.dataDir, "workspaces", ex.workspaceId!, ".devstudio", "TASK.md"), "utf8");
  assert.match(task_md, /VARIANT WORDING: keep the change small\./);
  const evidence = studio.artifacts.getJson<ExecutionEvidence>(ex.evidenceRef!)!;
  assert.equal(evidence.brief!.variant, "small");
  assert.match(studio.artifacts.get(evidence.brief!.ref)!.toString("utf8"), /VARIANT WORDING/);
  assert.equal(studio.prompts.activeRevision("dispatch.task-brief"), 0);
  await waitFor(() => Object.values(studio.store.state.executions).filter(e => e.planId === plan.id).every(finished), 60_000, 50);
  await app.close();
});

test("export as seed writes a loadable seed with a raised version, and only a person may do it", async () => {
  const seeds = mkdtempSync(join(tmpdir(), "devstudio-seeds-"));
  cpSync(resolve(ROOT, "registries/prompts"), seeds, { recursive: true });
  process.env.DEVSTUDIO_PROMPT_EXPORT_DIR = seeds;
  try {
    const { studio, app, call } = await setup("prompt-export");
    const body = withRule(seedBody(studio), "Prefer one step.");
    const saved = studio.prompts.save("planning.decompose", { body, params: { pathLimitSingle: 200, pathLimitMulti: 150 }, note: "one step" }, human);
    assert.equal((await call("POST", "/api/prompts/planning.decompose/export", { revision: 0 })).status, 400);
    const refused = await call("POST", "/api/prompts/planning.decompose/export", { revision: saved.revision, actor: { type: "agent", identity: "bot" } });
    assert.equal(refused.status, 403);
    const written = await call("POST", "/api/prompts/planning.decompose/export", { revision: saved.revision });
    assert.equal(written.status, 200, JSON.stringify(written.body));
    const seedVersion = studio.prompts.registry.prompt("planning.decompose").version;
    const [major, minor] = seedVersion.split(".").map(Number);
    assert.equal(written.body.version, `${major}.${minor + 1}.0`);
    const text = readFileSync(join(seeds, "planning.decompose.md"), "utf8");
    assert.match(text, /pathLimitSingle: 200 +# file paths listed for a one-repository request/, "front-matter comments are kept");
    const reloaded = new PromptRegistry(seeds, undefined).prompt("planning.decompose");
    assert.equal(reloaded.body, body);
    assert.equal(reloaded.version, written.body.version);
    assert.deepEqual(reloaded.params, { pathLimitSingle: 200, pathLimitMulti: 150 });
    assert.ok(studio.prompts.detail("planning.decompose").audit.some(a => a.action === "export" && a.revision === saved.revision));
    assert.equal(studio.ledger.query({ type: "prompt.seed.exported" }).length, 1);
    await app.close();
  } finally { delete process.env.DEVSTUDIO_PROMPT_EXPORT_DIR; }
});

test("trials need an operator, exports an approver; the timeout is shown before a trial", async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "prompt-trial-access"), reconcile: false, planProposer: new FixtureProposer() });
  const app = Fastify();
  const token = (c: string) => c.repeat(40);
  installAccess(app, parseCredentials([
    { id: "vic", role: "viewer", token: token("v") }, { id: "ola", role: "operator", token: token("o") }, { id: "ada", role: "approver", token: token("a") },
  ]));
  await registerRoutes(app, studio);
  const as = (who: string) => ({ authorization: `Bearer ${token(who)}` });
  const post = (url: string, who: string, payload: object) => app.inject({ method: "POST", url, headers: as(who), payload });
  assert.equal((await post("/api/prompts/planning.decompose/trial", "v", {})).statusCode, 403);
  assert.equal((await post("/api/prompts/planning.decompose/trial", "o", {})).statusCode, 400, "an operator gets past access control");
  assert.equal((await post("/api/prompts/planning.decompose/export", "o", { revision: 1 })).statusCode, 403);
  assert.equal((await post("/api/prompts/planning.decompose/export", "a", { revision: 1 })).statusCode, 400, "an approver gets past access control");
  const detail = (await app.inject({ method: "GET", url: "/api/prompts/planning.decompose", headers: as("v") })).json();
  assert.equal(detail.trial.timeoutMs, Number(process.env.DEVSTUDIO_PLANNER_TIMEOUT_MS) || 300_000);
  await app.close();
});
