import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { codexAdapter } from "../adapters/harness-codex/index.ts";
import { createHarnessRegistry } from "../adapters/harness-common/registry.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { pollJobs, RunnerWorker } from "../apps/runner-daemon/src/worker.ts";
import { checkedGit, run } from "../packages/common/fsutil.ts";
import { packageKey } from "../packages/persistence/store.ts";
import { FINDINGS_VERIFIER } from "../packages/verification-engine/workflows.ts";
import { CodexAppSession } from "../adapters/harness-codex/app-server.ts";
import type { AgentEvent, AgentInteraction, ExecutionAttempt, HarnessExecutionRequest, RuntimeAdapter } from "../packages/contracts/index.ts";

const formatQuestion = { id: "format", header: "Format", question: "Which output format should I use?", options: [
  { label: "Plain text (Recommended)", description: "Use a simple text file." }, { label: "Markdown", description: "Use a Markdown file." },
] };
const tool = (call_id: string, name: string, args: object) => ({ type: "function_call", call_id, name, arguments: JSON.stringify(args) });
const message = (id: string, text: string, phase?: "commentary" | "final_answer") =>
  ({ type: "message", id, role: "assistant", phase, content: [{ type: "output_text", text }] });
const roles = ["operator", "approver", "viewer"] as const;
const token = (role: string) => "synthetic_loopback_only_identity_" + role;
const mockScript = fileURLToPath(new URL("./fixtures/codex-responses.mjs", import.meta.url));
interface ModelRequest {
  input: Array<{ type: string; role?: string; call_id?: string; output?: unknown; content?: unknown }>;
  headersHaveAuth: boolean;
}

test("Codex App Server carries steering, replies and one-time approvals locally and over the runner job channel",
  { timeout: 120_000 }, async t => {
  if (!(await codexAdapter().discover()).supportsUserReplies) {
    t.skip("Codex CLI 0.171 or newer is required for the mock-provider test");
    return;
  }
  await t.test("local native runtime", t => exerciseInteractions(t, "native"));
  await t.test("authenticated pull runner", t => exerciseInteractions(t, "remote"));
});

test("isolated Docker Codex App Server carries steering, replies and one-time approvals", {
  skip: process.env.DEVSTUDIO_TEST_CODEX_DOCKER !== "1", timeout: 300_000,
}, t => exerciseInteractions(t, "docker"));

test("read-only Codex reviews steer, accept replies and deliver verified findings", { timeout: 120_000 }, async t => {
  if (!(await codexAdapter().discover()).supportsUserReplies) {
    t.skip("Codex CLI 0.171 or newer is required for the mock-provider test");
    return;
  }
  await t.test("local native runtime", t => exerciseInteractions(t, "native", "review"));
  await t.test("authenticated pull runner", t => exerciseInteractions(t, "remote", "review"));
  await t.test("independent verification rejects an incorrect citation", t => exerciseInteractions(t, "native", "incorrect-citation"));
});

test("isolated Docker Codex reviews steer, accept replies and deliver verified findings", {
  skip: process.env.DEVSTUDIO_TEST_CODEX_DOCKER !== "1", timeout: 300_000,
}, t => exerciseInteractions(t, "docker", "review"));

// Needs no Codex binary: a scripted App Server peer behind a fake duplex runtime.
test("Codex App Server fails a turn Codex interrupted on its own; only a Studio cancel is cancelled", async () => {
  for (const studioCancel of [false, true]) {
    let line!: (stream: "stdout" | "stderr", text: string) => void;
    let exit!: (code: number | null) => void;
    let exited = false;
    const send = (message: object) => queueMicrotask(() => line("stdout", JSON.stringify(message)));
    const interrupted = () => send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } } });
    const runtime = {
      launch: async (_rt: unknown, _spec: unknown, onLine: typeof line, onExit: typeof exit) => { line = onLine; exit = onExit; return { pid: 1, runtimeId: "rt" }; },
      writeInput: async (_rt: unknown, text: string | null) => {
        if (text === null) { if (!exited) { exited = true; queueMicrotask(() => exit(0)); } return; }
        const { id, method } = JSON.parse(text);
        const result = method === "thread/start" ? { thread: { id: "thread-1" } } : method === "turn/start" ? { turn: { id: "turn-1" } } : {};
        if (id !== undefined) send({ id, result });
        if (method === "turn/interrupt") interrupted();
      },
      terminate: async () => { if (!exited) { exited = true; exit(null); } },
    } as unknown as RuntimeAdapter;
    const request = { execution: {}, launch: {}, runtime: { runtime: "native", workspacePath: "/repo" },
      context: { renderedBrief: { text: "Do the work" } } } as unknown as HarnessExecutionRequest;
    const session = new CodexAppSession(request, runtime);
    await session.start();
    if (studioCancel) await session.cancel();
    else interrupted();
    const events: AgentEvent[] = [];
    for await (const event of session.events(0)) events.push(event);
    assert.equal(session.inspect().state, studioCancel ? "cancelled" : "failed");
    assert.equal(events.some(e => e.type === "error" && e.text === "the agent cancelled its own turn"), !studioCancel);
  }
});

async function exerciseInteractions(t: import("node:test").TestContext, mode: "native" | "remote" | "docker",
    scenario: "change" | "review" | "incorrect-citation" = "change") {
  const docker = mode === "docker";
  const remote = mode === "remote";
  const review = scenario !== "change";
  const data = join(DATA, scenario + "-" + mode);
  const instruction = review ? "Review the cache setting first." : "Use the plain-text greeting.";
  const question = review ? { id: "focus", header: "Focus", question: "Which file should I review?", options: [
    { label: "settings.txt", description: "Review the cache configuration." }, { label: "README.md", description: "Review the documentation." },
  ] } : formatQuestion;
  const answer = question.options[0].label;
  const replies = { [question.id]: answer };
  const settings = "cache_enabled=false";
  const report = { reviewedPaths: ["settings.txt"], findings: [
    { path: "settings.txt", line: 1, severity: "low", summary: "Caching is disabled.",
      evidence: scenario === "incorrect-citation" ? "cache_enabled=true" : settings },
  ] };
  let mockState = "";
  let port = 38462;
  const responses = [
    message("pre-steer", review ? "I am starting the source review." : "I am preparing the greeting.", "commentary"),
    tool("ask-user", "request_user_input", { questions: [question] }),
    ...(review ? [
      tool("read-source", "exec_command", { cmd: "cat settings.txt" }),
      tool("attempt-write", "exec_command", { cmd: "printf 'cache_enabled=true\\n' > settings.txt" }),
      message("findings", JSON.stringify(report), "final_answer"),
    ] : [
      tool("approved-touch", "exec_command", { cmd: "touch greeting.txt" }),
      tool("denied-touch", "exec_command", { cmd: "touch denied.txt" }),
      message("done", "The approved greeting file is ready.", "final_answer"),
    ]),
  ];
  const ready = () => waitFor(() => existsSync(mockState + "-ready") && !!readFileSync(mockState + "-ready", "utf8"), 8000, 25);
  if (!docker) {
    mkdirSync(data);
    mockState = join(data, "codex-mock");
    writeFileSync(mockState + "-items.json", JSON.stringify(responses));
    const child = spawn(process.execPath, [mockScript, mockState, "0"], { env: {}, stdio: ["ignore", "ignore", "inherit"] });
    const closed = once(child, "close");
    t.after(async () => { child.kill(); await closed; });
    await ready();
    port = Number(readFileSync(mockState + "-ready", "utf8"));
  }

  const studio = await createPlatform({ dataDir: data });
  const adapter = codexAdapter({
    mockProviderUrl: "http://127.0.0.1:" + port + "/v1",
    approvalCommands: ["touch"],
  });
  if (docker) {
    const prepare = adapter.prepare.bind(adapter);
    adapter.prepare = async (context, runtime) => {
      const filename = ".devstudio/codex-mock.mjs";
      mockState = join(runtime.workspacePath, ".devstudio", "codex-mock");
      const network = await run("docker", ["network", "inspect", "--format", "{{.Internal}}", runtime.env.DEVSTUDIO_NETWORK]);
      assert.equal(network.stdout.trim(), "true");
      copyFileSync(mockScript, join(runtime.workspacePath, filename));
      writeFileSync(mockState + "-items.json", JSON.stringify(responses));
      const start = await run("docker", ["exec", "-d", runtime.runtimeId, "node", filename]);
      assert.equal(start.code, 0, start.stderr);
      await ready();
      return prepare(context, runtime);
    };
  }
  studio.harnesses.codex = adapter;
  const api = Fastify();
  const credentials = [
    ...roles.map(role => ({ id: role, role, token: token(role) })),
    { id: "mock-runner", role: "runner", runnerId: "mock-runner", token: token("runner") },
  ];
  installAccess(api, parseCredentials(credentials));
  await registerRoutes(api, studio);
  const stop = new AbortController();
  let jobs: Promise<void> | undefined;
  let execution: ExecutionAttempt;
  t.after(async () => {
    try {
      if (execution && studio.engine.activeCount()) {
        await studio.engine.cancel(execution.executionId);
        await waitFor(() => studio.engine.activeCount() === 0, 8000, 30);
      }
    } finally { stop.abort(); await jobs; await api.close(); }
  });

  let runnerId = studio.local.runnerId + (docker ? "-docker" : "");
  if (remote) {
    runnerId = "mock-runner";
    const address = await api.listen({ host: "127.0.0.1", port: 0 });
    const post = async (path: string, body: unknown) => {
      const response = await fetch(address + "/api" + path, {
        method: "POST", headers: { authorization: "Bearer " + token("runner"), "content-type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
      return result;
    };
    await post("/runners/register", { ...studio.local, runnerId, poolId: "acceptance", jobTransport: "pull-v1" });
    jobs = pollJobs(new RunnerWorker(runnerId, "native", { ...createHarnessRegistry(), codex: adapter }), runnerId, post, stop.signal);
    await waitFor(() => studio.remoteJobs.available(runnerId), 8000, 25);
  }

  const source = join(data, "source");
  mkdirSync(source);
  await checkedGit(source, "init", "-q", "-b", "main");
  if (review) {
    writeFileSync(join(source, "settings.txt"), settings + "\n");
    writeFileSync(join(source, "README.md"), "# Cache configuration\n");
    await checkedGit(source, "add", ".");
    await checkedGit(source, "-c", "user.name=acceptance", "-c", "user.email=acceptance@example.test", "commit", "-qm", "Review fixture");
  }
  const baseline = review ? await checkedGit(source, "rev-parse", "HEAD") : undefined;
  const repo = await studio.registerRepository(source, undefined, { readOnly: review });
  const initiative = review
    ? await studio.createInitiative("Review cache configuration", "Evidence from the approved source", [repo.id], "review")
    : await studio.createInitiative("Create a greeting file", "Ask about its format", [repo.id], "bootstrap",
      { test: "test -f greeting.txt && test ! -e denied.txt" });
  const plan = await studio.planInitiative(initiative.id);
  const wp = plan.packages[0];
  wp.spec.execution.maxAttempts = 1;
  if (docker) wp.spec.execution.resources = { cpu: 1, memoryGB: 2 };
  studio.approvePlan(plan.id);
  execution = await studio.engine.dispatch(plan.id, wp.metadata.id,
    { harness: "codex", network: docker ? "approved-model-endpoints" : "approved-registry", runnerId });
  const url = "/api/executions/" + execution.executionId;
  const inject = (role: typeof roles[number], path = "", payload?: object) => api.inject({
    method: payload ? "POST" : "GET", url: url + path, headers: { authorization: "Bearer " + token(role) }, payload,
  });
  const wait = async (predicate: () => boolean) => {
    await waitFor(() => predicate() || execution.state === "Failed", docker ? 210_000 : 22_000, 25);
    assert.notEqual(execution.state, "Failed", execution.error ?? JSON.stringify(
      studio.store.state.environments[execution.environmentId ?? ""]?.compiled?.physicalPlan?.candidates));
  };
  const next = async (kind: AgentInteraction["kind"]) => {
    await wait(() => studio.engine.pendingInteractions(execution.executionId).some(i => i.kind === kind));
    const res = await inject("viewer");
    assert.equal(res.statusCode, 200, res.body);
    const value = res.json<{ interactions: AgentInteraction[] }>().interactions.find(i => i.kind === kind);
    assert.ok(value, "expected " + kind);
    return value;
  };

  const history = (): ModelRequest[] => {
    const file = mockState + "-received.jsonl";
    return mockState && existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line)) : [];
  };
  await wait(() => execution.state === "Running" && history().length === 1);
  assert.equal(execution.interactive, true);
  const steer = await inject("operator", "/steer", { instruction });
  assert.equal(steer.statusCode, 200, steer.body);
  assert.equal(steer.json().delivery, "live");
  writeFileSync(mockState + "-release", "");

  const pendingQuestion = await next("question");
  assert.ok(pendingQuestion.kind === "question" && pendingQuestion.questions[0].question === question.question);
  assert.ok(history()[1].input.some(item => item.type === "message" && item.role === "user" &&
    JSON.stringify(item.content).includes(instruction)), "steering reached the next request of the same turn");
  const replyPath = "/interactions/" + pendingQuestion.id + "/reply";
  assert.equal((await inject("viewer", replyPath, { answers: replies })).statusCode, 403);
  assert.equal((await inject("operator", replyPath, { answers: { unrelated: answer } })).statusCode, 400);
  const replied = await inject("operator", replyPath, { answers: replies });
  assert.equal(replied.statusCode, 200, replied.body);
  assert.equal((await inject("operator", replyPath, { answers: replies })).statusCode, 400);

  const output = (index: number, callId: string) => history()[index].input.find(item => item.call_id === callId && item.type === "function_call_output")?.output;
  if (review) {
    const invalid = scenario === "incorrect-citation";
    if (invalid) await waitFor(() => execution.state === "Failed" || execution.state === "Succeeded", 22_000, 25);
    else await wait(() => execution.state === "Succeeded");
    assert.equal(studio.store.state.leases[execution.leaseId!].runnerId, runnerId);
    assert.equal(history().length, 5);
    assert.ok(history().every(request => !request.headersHaveAuth));
    assert.match(String(output(2, "ask-user")), /settings\.txt/);
    assert.match(String(output(3, "read-source")), /cache_enabled=false/);
    assert.match(String(output(4, "attempt-write")), /operation not permitted|permission denied|read-only file system/i);
    assert.equal(execution.changeSetId, undefined);
    assert.equal(await checkedGit(source, "rev-parse", "HEAD"), baseline);
    assert.equal(await checkedGit(source, "status", "--porcelain"), "");
    const workspace = join(data, "workspaces", execution.workspaceId!);
    assert.equal(await checkedGit(workspace, "status", "--porcelain"), "");
    assert.equal(readFileSync(join(workspace, "settings.txt"), "utf8"), settings + "\n");
    const result = await inject("viewer");
    assert.equal(result.statusCode, 200, result.body);
    const detail = result.json();
    assert.deepEqual(detail.evidence.changedFiles, []);
    const check = detail.evidence.acceptanceValidation.checks.find((check: { name: string }) => check.name === FINDINGS_VERIFIER);
    const delivery = Object.values(studio.store.state.deliveries).find(d => d.executionId === execution.executionId);
    assert.equal(check.passed, !invalid);
    if (invalid) {
      assert.equal(execution.state, "Failed");
      assert.match(check.detail, /evidence does not match a reviewed source line/);
      assert.equal(detail.report, null);
      assert.equal(delivery, undefined);
      return;
    }
    assert.deepEqual(detail.report, { verifier: FINDINGS_VERIFIER, baseline, ...report });
    assert.equal(studio.store.state.packageStates[packageKey(plan.id, wp.metadata.id)].state, "Delivered");
    assert.equal(delivery?.strategy, "findings-report");
    assert.deepEqual(detail.interactions, []);
    assert.ok(detail.events.some((event: { eventType: string }) => event.eventType === "delivery.findings.created"));
    assert.ok(detail.events.every((event: { eventType: string }) => event.eventType !== "agent.approval.requested"));
    return;
  }
  const approved = await next("approval");
  assert.ok(approved.kind === "approval" && approved.command?.includes("touch greeting.txt"));
  assert.match(JSON.stringify(output(2, "ask-user")), /Plain text \(Recommended\)/);
  const approvalPath = (id: string) => "/interactions/" + id + "/approval";
  assert.equal((await inject("operator", approvalPath(approved.id), { decision: "approve" })).statusCode, 403);
  const accepted = await inject("approver", approvalPath(approved.id), { decision: "approve" });
  assert.equal(accepted.statusCode, 200, accepted.body);
  const denied = await next("approval");
  assert.ok(denied.kind === "approval" && denied.command?.includes("touch denied.txt"));
  assert.notEqual(denied.id, approved.id);
  const rejected = await inject("approver", approvalPath(denied.id), { decision: "deny" });
  assert.equal(rejected.statusCode, 200, rejected.body);

  await wait(() => execution.state === "Succeeded");
  assert.equal(studio.store.state.leases[execution.leaseId!].runnerId, runnerId);
  assert.equal(history().length, 5);
  assert.ok(history().every(request => !request.headersHaveAuth));
  assert.match(JSON.stringify(output(3, "approved-touch")), /code 0/);
  assert.match(JSON.stringify(output(4, "denied-touch")), /reject|denied/i);
  assert.ok(execution.changeSetId);
  assert.deepEqual(studio.store.state.changeSets[execution.changeSetId].changedFiles, ["greeting.txt"]);
  assert.deepEqual(studio.engine.pendingInteractions(execution.executionId), []);
  const events = studio.ledger.query({ executionId: execution.executionId });
  const humanResponses = events.filter(event => event.eventType === "agent.interaction.responded");
  assert.equal(humanResponses.length, 3);
  assert.ok(humanResponses.some(event => event.actor.identity === "operator" && !JSON.stringify(event).includes(answer)));
  if (mode === "native") {
    const batch = studio.integration.enqueue(initiative.id, [execution.changeSetId]);
    await studio.integration.process(batch.id);
    assert.equal(batch.state, "published", JSON.stringify(batch.steps));
    assert.equal(await checkedGit(source, "ls-tree", "--name-only", batch.acceptedHead!), "greeting.txt");
  }
}

// wave3-B4: Codex App Server approvals expire through the engine. A scripted App Server stands in for the `codex` executable
// (tests/fixtures/codex-app-server-peer.cjs), so this runs with no Codex install: the approval carries its expiry, an
// unanswered request is declined for Codex, which carries on, a late answer is refused with the reason, and an answer in
// time still reaches Codex.
test("Codex App Server approvals expire when no one answers, and a late answer is refused", { timeout: 60_000 }, async t => {
  const bin = join(DATA, "scripted-codex-bin");
  mkdirSync(bin, { recursive: true });
  const peer = fileURLToPath(new URL("./fixtures/codex-app-server-peer.cjs", import.meta.url));
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${peer}" "$@"\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = bin + ":" + path;
  t.after(() => { process.env.PATH = path; });

  for (const answer of ["none", "approve"] as const) await t.test(answer === "none" ? "no one answers" : "an approver answers in time", async t => {
    const data = join(DATA, "codex-expiry-" + answer);
    const studio = await createPlatform({ dataDir: data });
    // a loopback provider URL makes this an App Server session that needs no credential; the scripted peer never calls it
    studio.harnesses.codex = codexAdapter({ mockProviderUrl: "http://127.0.0.1:9/v1" });
    const { revision } = studio.scope.readScope("workspace", "default");
    studio.scope.writeScope("workspace", "default", { revision, set: { approvalTimeoutMinutes: answer === "none" ? 0.01 : 5 } }, "test");
    const source = join(data, "source");
    mkdirSync(source);
    await checkedGit(source, "init", "-q", "-b", "main");
    const repo = await studio.registerRepository(source);
    const initiative = await studio.createInitiative("Write notes", "Record the approval decision", [repo.id], "bootstrap", { test: "test -f notes.txt" });
    const plan = await studio.planInitiative(initiative.id);
    const wp = plan.packages[0];
    wp.spec.execution.maxAttempts = 1;
    studio.approvePlan(plan.id);
    const execution = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "codex", network: "approved-registry" });
    t.after(async () => { if (studio.engine.activeCount()) await studio.engine.cancel(execution.executionId).catch(() => {}); });
    const approval = () => studio.engine.pendingInteractions(execution.executionId).find(i => i.kind === "approval");
    await waitFor(() => !!approval()?.expiresAt || ["Failed", "Succeeded"].includes(execution.state), 20_000, 10);
    assert.equal(execution.integration?.id, "codex.app-server", execution.error);
    const pending = approval()!;
    assert.ok(pending.kind === "approval" && pending.command === "touch approved.txt");
    assert.ok(Date.parse(pending.expiresAt!) > Date.now() - 1000);
    if (answer === "approve") await studio.engine.respondToInteraction(execution.executionId, pending.id, { kind: "approval", decision: "approve" }, "approver");
    await waitFor(() => ["Failed", "Succeeded"].includes(execution.state), 20_000, 25);
    assert.equal(execution.state, "Succeeded", execution.error);
    const workspace = join(data, "workspaces", execution.workspaceId!);
    assert.equal(readFileSync(join(workspace, "notes.txt"), "utf8"), `decision: ${answer === "none" ? "decline" : "accept"}\n`, "Codex received the decision");
    const expired = studio.ledger.query({ executionId: execution.executionId, type: "agent.interaction.expired" });
    const responded = studio.ledger.query({ executionId: execution.executionId, type: "agent.interaction.responded" });
    if (answer === "approve") {
      assert.equal(expired.length, 0);
      assert.equal(responded.length, 1);
      return;
    }
    assert.deepEqual(expired.map(e => e.payload), [{ id: pending.id, kind: "approval", decision: "deny", reason: "no one answered in time", expiresAt: pending.expiresAt }]);
    assert.equal(responded.length, 0, "no person answered");
    await assert.rejects(studio.engine.respondToInteraction(execution.executionId, pending.id, { kind: "approval", decision: "approve" }),
      /no one answered in time/);
  });
});
