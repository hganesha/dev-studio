import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { ROOT, checkedGit } from "../packages/common/fsutil.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { exportNames, type PlanProposer, type PlanProposerInput } from "../packages/planning-engine/plan-proposer.ts";
import { MAX_PACKAGES } from "../packages/planning-engine/plan-validation.ts";
import { codexAdapter } from "../adapters/harness-codex/index.ts";
import { BRIEF_SAMPLES, PromptStore, renderDispatchBrief, renderLaunchPrompt, renderPlanningPrompt } from "../packages/prompts/index.ts";
import type { ExecutionAttempt, ExecutionEvidence, RuntimeHandle } from "../packages/contracts/index.ts";

type Studio = Awaited<ReturnType<typeof createPlatform>>;
const human = { type: "human" as const, identity: "prompt-tester" };
const finished = (ex: ExecutionAttempt) => ["Succeeded", "Failed", "Cancelled"].includes(ex.state);

/** A proposer that records what it was sent and answers with a fixed proposal, as a model would. */
class RecordingProposer implements PlanProposer {
  sent: PlanProposerInput[] = [];
  constructor(private reply: string) {}
  async propose(input: PlanProposerInput) { this.sent.push(input); return { raw: this.reply, via: "recorded" }; }
}

// ───────── phase 2: a plan shows its prompt and reply ─────────

test("a model-proposed plan records its prompt revisions, the prompt it sent and the raw reply, and replaying the prompt reproduces the request", async () => {
  const reply = JSON.stringify({ rationale: "retry and greeting are separate", packages: [
    { id: "WP-01", title: "Greeting fix", objective: "Handle empty names in greet().", writable: ["src/greeting.js", "test/greeting.test.js"], dependsOn: [] },
  ] });
  const proposer = new RecordingProposer(reply);
  const dataDir = join(DATA, "plan-provenance");
  const studio = await createPlatform({ dataDir, reconcile: false, planProposer: proposer });
  const [repo] = await studio.bootstrapFixtures(["node-service"]);
  const initiative = await studio.createInitiative("Split greeting", "Fix greeting for empty names", [repo.id], "feature", undefined, undefined, undefined, undefined, true);
  const plan = await studio.planInitiative(initiative.id);
  assert.equal(plan.planner, "model-supervisor via recorded");
  assert.equal(proposer.sent.length, 1);
  const sent = proposer.sent[0];

  // provenance: revisions with digests, the prompt and the reply as content-addressed artifacts
  assert.deepEqual(plan.promptRefs!.map(r => [r.id, r.revision]), [["planning.decompose", 0], ["planning.package-objective", 0]]);
  assert.equal(plan.promptRefs![0].digest, studio.prompts.resolve("planning.decompose").digest);
  assert.equal(studio.artifacts.get(plan.planningArtifacts!.prompt)!.toString("utf8"), sent.prompt, "the stored prompt is exactly what the model was sent");
  assert.equal(studio.artifacts.get(plan.planningArtifacts!.reply!)!.toString("utf8"), reply, "the stored reply is the model's raw text");

  // replaying: the recorded revision rendered from the same inputs is the same request, byte for byte
  const [template] = plan.promptRefs!;
  const replayed = renderPlanningPrompt({ initiative, paths: sent.paths, workflow: "feature", verifyCommand: plan.packages[0].spec.verifyCommand,
    maxPackages: MAX_PACKAGES, repositories: [{ name: repo.name, directory: exportNames([repo.name])[0], paths: sent.paths, verifyCommand: plan.packages[0].spec.verifyCommand }] },
  studio.prompts.resolve(template.id as "planning.decompose", template.revision));
  assert.equal(replayed, sent.prompt);

  // the Plan tab reads it through the API
  const app = Fastify(); await registerRoutes(app, studio);
  const shown = (await app.inject({ method: "GET", url: `/api/plans/${plan.id}/planner-prompt` })).json();
  assert.equal(shown.prompt, sent.prompt);
  assert.equal(shown.reply, reply);
  assert.deepEqual(shown.promptRefs, plan.promptRefs);

  // a revision activated in the Studio is what the next plan is made from, and the plan says so
  const edited = studio.prompts.resolve("planning.decompose").body.replace("Rules:\n", "Rules:\n- Prefer fewer, larger packages.\n");
  const saved = studio.prompts.save("planning.decompose", { body: edited, note: "prefer fewer packages" }, human);
  studio.prompts.activate("planning.decompose", saved.revision, human);
  const next = await studio.planInitiative(initiative.id);
  assert.deepEqual(next.promptRefs![0], { id: "planning.decompose", revision: 1, digest: saved.digest });
  assert.match(proposer.sent[1].prompt, /- Prefer fewer, larger packages\.\n/);
  assert.equal(studio.artifacts.get(next.planningArtifacts!.prompt)!.toString("utf8"), proposer.sent[1].prompt);
  const usage = (await app.inject({ method: "GET", url: "/api/prompts/planning.decompose/usage" })).json();
  assert.deepEqual(usage.usage, { 0: { plans: [plan.id], executions: [] }, 1: { plans: [next.id], executions: [] } });
  await app.close();
});

test("a plan whose model call fails still records the prompt it would have sent, without a reply", async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "plan-provenance-fallback"), reconcile: false,
    planProposer: { propose: async () => { throw new Error("model planning is turned off"); } } });
  const [repo] = await studio.bootstrapFixtures(["node-service"]);
  const initiative = await studio.createInitiative("Split", "Add a retry helper and a CLI", [repo.id], "feature", undefined, undefined, undefined, undefined, true);
  const plan = await studio.planInitiative(initiative.id);
  assert.equal(plan.planner, studio.supervisor.name, "fell back to the standard plan");
  assert.equal(plan.promptRefs?.[0].id, "planning.decompose");
  assert.match(studio.artifacts.get(plan.planningArtifacts!.prompt)!.toString("utf8"), /^You are planning software work/);
  assert.equal(plan.planningArtifacts!.reply, undefined);
});

// ───────── phase 2: the brief is rendered once ─────────

async function bootstrapPlan(studio: Studio, name: string, scope: string[]) {
  const source = join(DATA, name);
  mkdirSync(source);
  await checkedGit(source, "init", "-q", "-b", "main");
  const repository = await studio.registerRepository(source);
  const initiative = await studio.createInitiative("Bootstrap tool", "Print a fixture response", [repository.id], "bootstrap", { test: "test -f app.cjs" });
  const plan = await studio.planInitiative(initiative.id);
  const wp = plan.packages[0];
  wp.spec.scope = { writable: scope, protected: [] };
  return { plan, wp };
}
const taskFile = (studio: Studio, ex: ExecutionAttempt) => readFileSync(join(studio.dataDir, "workspaces", ex.workspaceId!, ".devstudio", "TASK.md"), "utf8");

test("dispatch renders the brief once: TASK.md, the agent's prompt, the stored brief and the evidence agree", { timeout: 120_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "brief-once"), reconcile: false });
  const { plan, wp } = await bootstrapPlan(studio, "brief-once-source", ["app.cjs", "prompt.txt", "task.md"]);
  wp.spec.execution.maxAttempts = 1;
  wp.spec.execution.fixture = { stepDelayMs: 20, edits: [{ path: "app.cjs", content: "console.log('ok');\n" }], recordPrompt: { prompt: "prompt.txt", task: "task.md" } };
  studio.approvePlan(plan.id);
  const ex = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture" });
  await waitFor(() => finished(ex), 60_000, 20);
  assert.equal(ex.state, "Succeeded", ex.error);
  const workspace = join(studio.dataDir, "workspaces", ex.workspaceId!);
  const task = taskFile(studio, ex);
  assert.equal(readFileSync(join(workspace, "task.md"), "utf8"), task, "the agent read the TASK.md the control plane wrote");
  assert.equal(readFileSync(join(workspace, "prompt.txt"), "utf8"), renderLaunchPrompt(task), "the agent's prompt is TASK.md in the launch wrapper");
  assert.equal(studio.artifacts.get(ex.briefRef!)!.toString("utf8"), task);
  assert.deepEqual(ex.promptRefs!.map(r => [r.id, r.revision]), [["dispatch.task-brief", 0], ["dispatch.services-note", 0], ["dispatch.retry-note", 0],
    ["dispatch.launch-wrapper", 0], ["dispatch.codex-report-suffix", 0]]);
  const evidence = studio.artifacts.getJson<ExecutionEvidence>(ex.evidenceRef!)!;
  assert.deepEqual(evidence.brief, { ref: ex.briefRef, promptRefs: ex.promptRefs });
});

test("a retry keeps the revisions of the attempt it continues and tells the agent why the last attempt failed", { timeout: 180_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "brief-retry"), reconcile: false });
  const { plan, wp } = await bootstrapPlan(studio, "brief-retry-source", ["app.cjs"]);
  wp.spec.execution.maxAttempts = 2;
  wp.spec.execution.fixture = { stepDelayMs: 400, edits: [{ path: "app.cjs", content: "console.log('ok');\n" }], violateScope: "outside.txt" };
  studio.approvePlan(plan.id);
  const first = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture" });
  await waitFor(() => !!first.promptRefs || finished(first), 30_000, 10);
  assert.equal(first.promptRefs?.[0].revision, 0, first.error);
  // a new wording becomes active while attempt 1 runs: the retry still uses what attempt 1 used
  const body = studio.prompts.resolve("dispatch.task-brief").body.replace("## Objective\n", "## Objective (new wording)\n");
  studio.prompts.activate("dispatch.task-brief", studio.prompts.save("dispatch.task-brief", { body, note: "new heading" }, human).revision, human);
  await waitFor(() => finished(first), 60_000, 20);
  assert.equal(first.state, "Failed");
  assert.match(first.error!, /^scope:/);
  await waitFor(() => Object.values(studio.store.state.executions).some(e => e.attempt === 2 && finished(e)), 90_000, 50);
  const second = Object.values(studio.store.state.executions).find(e => e.attempt === 2)!;
  assert.deepEqual(second.promptRefs, first.promptRefs, "the retry pinned attempt 1's revisions");
  const task = taskFile(studio, second);
  assert.doesNotMatch(task, /new wording/);
  assert.match(task, /## Previous attempt\nAttempt 1 of this work package failed/);
  assert.match(task, /It changed files outside the writable scope\./);
  assert.match(task, /- outside\.txt \(outside writable scope\)/);
  assert.ok(task.indexOf("## Previous attempt") < task.indexOf("## Rules"), "the note comes before the rules");
  assert.doesNotMatch(taskFile(studio, first), /Previous attempt/, "a first attempt has no retry note");
});

test("Codex report prompts come from the control plane: exec uses the resolved suffix", async () => {
  const store = new PromptStore(join(mkdtempSync(join(tmpdir(), "prompts-")), "prompts.json"));
  const suffix = store.resolve("dispatch.codex-report-suffix").body.replace("Return the report", "MARKER: return the report");
  store.activate("dispatch.codex-report-suffix", store.save("dispatch.codex-report-suffix", { body: suffix, note: "marker" }, human).revision, human);
  const review = BRIEF_SAMPLES["review-file"];
  const rendered = renderDispatchBrief(review, { harness: "codex", prompts: store });
  assert.match(rendered.codexReportPrompt!, /MARKER: return the report/);
  assert.ok(rendered.codexReportPrompt!.startsWith(rendered.launchPrompt));
  assert.match(rendered.replyText!, /Return the findings as raw JSON in your final reply/, "App Server reviews get the reply-delivery brief");
  assert.equal(renderDispatchBrief(review, { harness: "claude", prompts: store }).codexReportPrompt, undefined);
  const home = mkdtempSync(join(tmpdir(), "codex-home-"));
  const adapter = codexAdapter() as any;
  adapter.discover = async () => ({ available: true, supportsUserReplies: false, supports: {}, integration: {} });
  const runtime: RuntimeHandle = { runtimeId: "RT-1", runtime: "native", workspacePath: home, env: { HOME: home }, readOnlySource: true, enforcedReadOnlySource: true };
  const launch = await adapter.prepare({ ...review, renderedBrief: rendered }, runtime);
  assert.equal(launch.args.at(-1), rendered.codexReportPrompt);
});

// ───────── phase 2: a remote runner sends exactly TASK.md ─────────

async function startRunner(studio: Studio, runnerId: string) {
  const token = `synthetic_runner_token_for_loopback_only_${runnerId}`;
  const api = Fastify();
  installAccess(api, parseCredentials([{ id: runnerId, role: "runner", runnerId, token }]));
  await registerRoutes(api, studio);
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  // the runner gets no prompt overlay and no DEVSTUDIO_PROMPTS_DIR: it only has the seeds in git
  const child = spawn(process.execPath, ["--import", "tsx", "apps/runner-daemon/src/daemon.ts", "--api", address + "/api", "--id", runnerId, "--jobs", "--runtime", "native"],
    { cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, DEVSTUDIO_TOKEN: token }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout!.on("data", d => { output += d; }); child.stderr!.on("data", d => { output += d; });
  const exit = once(child, "exit");
  await waitFor(() => studio.remoteJobs.available(runnerId) || child.exitCode !== null, 12_000, 50);
  assert.equal(studio.remoteJobs.available(runnerId), true, output);
  return { output: () => output, close: async () => { child.kill("SIGTERM"); await exit; await api.close(); } };
}

test("on a remote runner, TASK.md and the agent's prompt are the control plane's text, including a Studio revision the runner does not have", { timeout: 180_000 }, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "brief-remote"), reconcile: false });
  const runnerId = "brief-runner";
  const runner = await startRunner(studio, runnerId);
  try {
    const body = studio.prompts.resolve("dispatch.task-brief").body.replace("## Objective\n", "## Objective (Studio wording)\n");
    studio.prompts.activate("dispatch.task-brief", studio.prompts.save("dispatch.task-brief", { body, note: "studio wording" }, human).revision, human);
    const { plan, wp } = await bootstrapPlan(studio, "brief-remote-source", ["app.cjs", "prompt.txt", "task.md", "runner.txt"]);
    wp.spec.execution.maxAttempts = 1;
    wp.spec.execution.fixture = { stepDelayMs: 20, edits: [{ path: "app.cjs", content: "console.log('ok');\n" }], recordPrompt: { prompt: "prompt.txt", task: "task.md" } };
    wp.spec.verifyCommand = `test "$(cat .devstudio/runner-id)" = ${runnerId}`;
    studio.approvePlan(plan.id);
    const ex = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture", runnerId });
    await waitFor(() => finished(ex), 120_000, 50);
    assert.equal(ex.state, "Succeeded", (ex.error ?? "") + "\n" + runner.output());
    assert.equal(ex.pid, -1, "the runner owned the agent process");
    const workspace = join(studio.dataDir, "workspaces", ex.workspaceId!);
    const task = readFileSync(join(workspace, "task.md"), "utf8"), prompt = readFileSync(join(workspace, "prompt.txt"), "utf8");
    assert.equal(task, studio.artifacts.get(ex.briefRef!)!.toString("utf8"), "TASK.md on the runner is the brief the control plane rendered");
    assert.match(task, /## Objective \(Studio wording\)/, "the runner did not render the brief from its own seeds");
    assert.equal(prompt, renderLaunchPrompt(task), "the CLI prompt on the runner is TASK.md, unchanged, in the launch wrapper");
    assert.equal(ex.promptRefs![0].revision, 1);
  } finally { await runner.close(); }
});
