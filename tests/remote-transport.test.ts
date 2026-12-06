import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";
import { ROOT, checkedGit, git, run } from "../packages/common/fsutil.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { packageKey } from "../packages/persistence/store.ts";
import { digestOf } from "../packages/common/canonical.ts";
import { createHarnessRegistry } from "../adapters/harness-common/registry.ts";
import { RunnerWorker } from "../apps/runner-daemon/src/worker.ts";
import { exportWorkspace } from "../packages/runner-transport/workspace.ts";
import { RUNNER_JOB_VERSION, RunnerJobs } from "../packages/runner-transport/jobs.ts";
import { runtimeCommand } from "../packages/verification-engine/runtime.ts";
import { PullRuntimeAdapter } from "../adapters/runtime-remote/transport.ts";
import type { AgentContextBundle, ExecutionEvidence, LaunchDescriptor, PhysicalRuntimePlan, RuntimeHandle } from "../packages/contracts/index.ts";

async function startRunner(studio: Awaited<ReturnType<typeof createPlatform>>, runnerId: string, runtime: "native" | "docker") {
  const token = `synthetic_runner_token_for_loopback_only_${runnerId}`;
  const api = Fastify();
  installAccess(api, parseCredentials([{ id: runnerId, role: "runner", runnerId, token }]));
  await registerRoutes(api, studio);
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  const child = spawn(process.execPath, ["--import", "tsx", "apps/runner-daemon/src/daemon.ts",
    "--api", address + "/api", "--id", runnerId, "--jobs", "--runtime", runtime], {
    cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, DEVSTUDIO_TOKEN: token }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", data => { output += data.toString(); });
  child.stderr.on("data", data => { output += data.toString(); });
  const exit = once(child, "exit");
  return {
    token, api, output: () => output,
    wait: async () => {
      await waitFor(() => studio.remoteJobs.available(runnerId) || child.exitCode !== null, 12_000, 50);
      assert.equal(studio.remoteJobs.available(runnerId), true, output);
    },
    close: async () => { child.kill("SIGTERM"); await exit; await api.close(); },
  };
}

test("runner jobs reject foreign claims, stale epochs and duplicate completions", async () => {
  const jobs = new RunnerJobs();
  assert.equal(jobs.claim("runner-a", "previous-controller").job, null);
  await assert.rejects(jobs.call("offline", "RJOB-42", "inspect", null), /offline/);
  const pending = jobs.call("runner-a", "RJOB-42", "inspect", null);
  assert.equal(jobs.claim("runner-b", jobs.epoch).job, null);
  const job = jobs.claim("runner-a", jobs.epoch).job!;
  assert.equal(jobs.complete("runner-b", job.id, jobs.epoch, { ok: true, value: null }), false);
  assert.equal(jobs.complete("runner-a", job.id, "stale", { ok: true, value: null }), false);
  assert.equal(jobs.complete("runner-a", job.id, jobs.epoch, { ok: true, value: { alive: true, detail: "fixture" } }), true);
  assert.deepEqual(await pending, { alive: true, detail: "fixture" });
  assert.equal(jobs.complete("runner-a", job.id, jobs.epoch, { ok: true, value: null }), false);
});

test("legacy workers receive legacy jobs and reject descriptor jobs before claiming them", async () => {
  const jobs = new RunnerJobs();
  jobs.claim("legacy");
  const pending = jobs.call("legacy", "RJOB-42", "probeIntegrations", { harness: "codex" });
  assert.equal(jobs.claim("legacy", jobs.epoch).job, null);
  await assert.rejects(pending, /protocol v2 required/);
  const legacy = jobs.call("legacy", "RJOB-42", "preflight", { harness: "codex" });
  const job = jobs.claim("legacy", jobs.epoch).job!;
  assert.equal(job.v, 1);
  assert.ok(jobs.complete("legacy", job.id, jobs.epoch, { ok: true, value: { interactive: false } }));
  assert.deepEqual(await legacy, { interactive: false });
});

test("a worker rejects forced App Server, descriptor drift and downgrade before preparing the harness", async t => {
  const registry = createHarnessRegistry();
  const oldCaps = { ...await registry.codex.discover(), version: "0.170.0", available: true };
  registry.codex.discover = async () => oldCaps;
  const worker = new RunnerWorker("old-codex", "native", registry);
  t.after(() => worker.close());
  const dir = join(DATA, "descriptor-source");
  mkdirSync(dir);
  await checkedGit(dir, "init", "-q");
  await checkedGit(dir, "-c", "user.name=test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "test");
  const base = { id: "test", runtimeId: "RJOB-42", deadline: Date.now() + 30_000 };
  const plan: PhysicalRuntimePlan = {
    id: "descriptor", runtime: "native", runnerId: "old-codex", poolId: "daemon", environmentDigest: "-", imageKey: "-",
    dependencyCacheKey: "-", cacheStatus: "not-applicable", reuseStrategy: "native-toolchain", artifacts: [], candidates: [],
    estimatedProvisioningSeconds: 0, resources: { cpu: 1, memoryGB: 1, diskGB: 1, profile: "standard-implementation" },
  };
  await worker.execute({ ...base, operation: "provision", input: { plan, source: await exportWorkspace(dir) } });
  await worker.execute({ ...base, operation: "enforce", input: { policy: { network: "restricted", allowPaths: [],
    denyPaths: [], privileged: false, cpu: 1, memoryGB: 1 } } });
  const context = { renderedBrief: { launchPrompt: "synthetic command" } } as AgentContextBundle;
  await worker.execute({ ...base, operation: "hydrate", input: { contextBundle: context, instructionFiles: {} } });
  const descriptor: LaunchDescriptor = { v: 1, harness: "codex", integrationId: "codex.app-server", requirement: "required", contextDigest: digestOf(context) };
  const input = { harness: descriptor.harness, launchDescriptor: descriptor };
  await assert.rejects(worker.execute({ ...base, v: 999, operation: "preflight", input }), /unsupported runner job version/);
  await assert.rejects(worker.execute({ ...base, operation: "preflight", input }), /requires runner job protocol v2/);
  await assert.rejects(worker.execute({ ...base, v: RUNNER_JOB_VERSION, operation: "preflight", input }), /codex.app-server unavailable.*0.171/);
  await assert.rejects(worker.execute({ ...base, operation: "launch", input: { harness: "codex", context } }), /requires the descriptor accepted at preflight/);
  await assert.rejects(worker.execute({ ...base, v: RUNNER_JOB_VERSION, operation: "launch", input: { ...input, context: { ...context, steering: ["changed"] } } }), /mismatched hydrated context/);
  await assert.rejects(worker.execute({ ...base, v: RUNNER_JOB_VERSION, operation: "preflight", input: {
    harness: "codex", launchDescriptor: { ...descriptor, integrationId: "codex.exec" },
  } }), /cannot change the launch descriptor/);
});

test("a separately launched runner bootstraps an unborn repo, receives live steering and verifies delivery", { timeout: 45_000 }, async () => {
  const studio = await createPlatform({ dataDir: DATA });
  const runnerId = "acceptance-runner";
  const runner = await startRunner(studio, runnerId, "native");
  try {
    await runner.wait();
    const foreign = await runner.api.inject({ method: "POST", url: "/api/runners/foreign/jobs/claim",
      headers: { authorization: `Bearer ${runner.token}` }, payload: {} });
    assert.equal(foreign.statusCode, 403);
    const source = join(DATA, "unborn");
    mkdirSync(source);
    await checkedGit(source, "init", "-q", "-b", "main");
    const repo = await studio.registerRepository(source);
    const initiative = await studio.createInitiative("Create a greeting CLI", "Print a greeting", [repo.id], "bootstrap", {
      test: `test "$(cat .devstudio/runner-id)" = ${runnerId} && test "$(node app.cjs)" = hello`,
    });
    const plan = await studio.planInitiative(initiative.id);
    const wp = plan.packages[0];
    wp.spec.execution.fixture = { stepDelayMs: 450, edits: [{ path: "app.cjs", content: "console.log('hello');\n" }] };
    wp.spec.execution.maxAttempts = 1;
    studio.approvePlan(plan.id);
    const execution = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture", runnerId });
    await waitFor(() => execution.state === "Running" || execution.state === "Failed", 16_000, 30);
    assert.equal(execution.state, "Running", execution.error ?? runner.output());
    const response = await studio.engine.steer(execution.executionId, "Keep the CLI dependency-free");
    assert.equal(response.delivery, "live");
    await waitFor(() => ["Succeeded", "Failed"].includes(execution.state), 20_000, 40);
    assert.equal(execution.state, "Succeeded", execution.error ?? runner.output());
    assert.equal(execution.pid, -1);
    assert.equal(studio.store.state.leases[execution.leaseId!].runnerId, runnerId);
    assert.ok(studio.ledger.query({ executionId: execution.executionId }).some(event =>
      event.eventType === "agent.message" && JSON.stringify(event.payload).includes("received steering: Keep the CLI dependency-free")));
    const batch = studio.integration.enqueue(initiative.id, [execution.changeSetId!]);
    await studio.integration.process(batch.id);
    assert.equal(batch.state, "published", JSON.stringify(batch.steps));
    assert.equal(studio.store.state.packageStates[packageKey(plan.id, wp.metadata.id)].state, "Delivered");
    assert.match(await checkedGit(source, "show", batch.acceptedHead + ":app.cjs"), /console.log\('hello'\)/);
    assert.notEqual((await git(source, "rev-parse", "--verify", "HEAD")).code, 0);
  } finally {
    await runner.close();
  }
});


test("a pull runner registers probed integrations and relays fixture ACP approvals and steering over stdin", { timeout: 90_000 }, async t => {
  const studio = await createPlatform({ dataDir: join(DATA, "acp-controller") });
  const runnerId = "acp-runner";
  const runner = await startRunner(studio, runnerId, "native");
  t.after(() => runner.close());
  await runner.wait();
  const probes = studio.store.state.runners[runnerId].integrationProbes;
  assert.equal(probes?.["fixture.cli"]?.ok, true);
  assert.equal(probes?.["fixture.acp"]?.ok, true);
  assert.ok(Number.isFinite(Date.parse(probes["fixture.acp"].at)));
  assert.ok(probes["fixture.acp"].version);

  const fixture = studio.registry.get("harness.fixture")!;
  fixture.spec.harnessSettings = { integration: "fixture.acp", protocol: "acp" };
  const remote = studio.runtimes.remote as PullRuntimeAdapter;
  const write = remote.writeInput.bind(remote);
  const frames: { method?: string; result?: unknown; params?: unknown }[] = [];
  remote.writeInput = async (handle, text) => {
    if (text) frames.push(JSON.parse(text));
    await write(handle, text);
  };
  const source = join(DATA, "acp-source");
  mkdirSync(source);
  await checkedGit(source, "init", "-q", "-b", "main");
  const repo = await studio.registerRepository(source);
  const initiative = await studio.createInitiative("Create a greeting CLI", "Print a greeting", [repo.id], "bootstrap",
    { test: `test "$(cat .devstudio/runner-id)" = ${runnerId} && node app.cjs` });
  const plan = await studio.planInitiative(initiative.id);
  const wp = plan.packages[0];
  wp.spec.execution.fixture = { acp: { permissions: true }, edits: [{ path: "app.cjs", content: "console.log('hello');\n" }] };
  wp.spec.execution.maxAttempts = 1;
  studio.approvePlan(plan.id);
  const ex = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture", runnerId });
  await waitFor(() => studio.engine.pendingInteractions(ex.executionId).length > 0 || ex.state === "Failed", 30_000, 30);
  assert.equal(ex.state, "Running", ex.error ?? runner.output());
  assert.equal(ex.integration?.id, "fixture.acp");
  const approval = studio.engine.pendingInteractions(ex.executionId)[0];
  assert.equal(approval.kind, "approval");
  const instruction = "Keep the greeting short";
  assert.equal((await studio.engine.steer(ex.executionId, instruction)).delivery, "live");
  await studio.engine.respondToInteraction(ex.executionId, approval.id, { kind: "approval", decision: "approve" });
  await waitFor(() => ["Succeeded", "Failed"].includes(ex.state), 30_000, 40);
  assert.equal(ex.state, "Succeeded", ex.error ?? runner.output());
  assert.equal(ex.integration?.protocolVersion, 1);
  assert.equal(ex.integration?.agentInfo?.name, "devstudio-fixture");
  assert.deepEqual(ex.availableCommands?.["fixture-root"].map(c => c.name), ["inspect", "verify"]);
  assert.ok(frames.some(frame => frame.method === "initialize"));
  assert.ok(frames.some(frame => frame.method === "session/prompt" && JSON.stringify(frame.params).includes(instruction)));
  assert.ok(frames.some(frame => frame.result && JSON.stringify(frame.result).includes("selected")));
  const evidence = studio.artifacts.getJson<ExecutionEvidence>(ex.evidenceRef!);
  assert.deepEqual(evidence?.acpUsage?.totalCost, { amount: 1, currency: "credits" });
});

test("headless steering is queued and reaches the next attempt’s hydrated brief", { timeout: 240_000 }, async () => {
  const controlData = join(DATA, "steering-controller");
  const studio = await createPlatform({ dataDir: controlData });
  const source = join(DATA, "queue-source");
  mkdirSync(source);
  await checkedGit(source, "init", "-q", "-b", "main");
  const repository = await studio.registerRepository(source);
  const initiative = await studio.createInitiative("Bootstrap tool", "Print a fixture response", [repository.id], "bootstrap", { test: "node app.cjs" });
  const plan = await studio.planInitiative(initiative.id);
  const wp = plan.packages[0];
  wp.spec.execution.maxAttempts = 1;
  wp.spec.execution.fixture = {
    stepDelayMs: 220, crashAfterFirstEdit: true, edits: [{ path: "app.cjs", content: "console.log('fixture');\n" }],
  };
  const fixture = studio.harnesses.fixture;
  const discover = fixture.discover.bind(fixture);
  fixture.discover = async () => {
    const caps = await discover();
    return { ...caps, supports: { ...caps.supports, steer: false } };
  };
  studio.approvePlan(plan.id);
  const first = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture" });
  await waitFor(() => first.state === "Running" || first.state === "Failed", 7_000, 20);
  assert.equal(first.state, "Running", first.error);
  assert.equal((await studio.engine.steer(first.executionId, "Use the plain-text response")).delivery, "next-attempt");
  await waitFor(() => first.state === "Failed", 180_000, 20);
  const second = await studio.engine.resume(first.executionId);
  await waitFor(() => second.state === "Succeeded" || second.state === "Failed", 60_000, 20);
  assert.equal(second.state, "Succeeded", second.error);
  assert.match(readFileSync(join(controlData, "workspaces", second.workspaceId!, ".devstudio", "TASK.md"), "utf8"), /Use the plain-text response/);
});

test("a remote Docker worker runs the isolated provider connectivity check over its job channel", {
  skip: process.env.DEVSTUDIO_TEST_MODEL_EGRESS !== "1", timeout: 45_000,
}, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "docker-controller") });
  const runnerId = "docker-verification-runner";
  const runner = await startRunner(studio, runnerId, "docker");
  const source = join(DATA, "docker-transfer");
  mkdirSync(source);
  writeFileSync(join(source, "sample.txt"), "synthetic");
  await checkedGit(source, "init", "-q");
  await checkedGit(source, "add", "sample.txt");
  await checkedGit(source, "-c", "user.name=acceptance", "-c", "user.email=acceptance@example.test", "commit", "-qm", "synthetic fixture");
  const imageKey = "sha256:" + randomUUID().replaceAll("-", "");
  const plan: PhysicalRuntimePlan = {
    id: "remote-docker", cacheStatus: "miss", runtime: "docker", runnerId, poolId: "daemon",
    environmentDigest: "remote-docker", imageKey, dependencyCacheKey: "-", candidates: [], estimatedProvisioningSeconds: 1,
    reuseStrategy: "component-composition", resources: { cpu: 1, memoryGB: 1, diskGB: 5, profile: "standard-implementation" },
    artifacts: [{ kind: "dockerfile", name: "Dockerfile", content: "FROM node:22-alpine AS certs\nFROM postgres:16.6\nCOPY --from=certs /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt\nENTRYPOINT []\n" }],
    modelHosts: ["api.openai.com"],
  };
  const adapter = studio.runtimes.remote as PullRuntimeAdapter;
  let handle: RuntimeHandle | undefined;
  try {
    await runner.wait();
    handle = await adapter.provision(plan, source, { modelAccess: true });
    await adapter.enforce(handle, { network: "approved-model-endpoints", allowPaths: [], denyPaths: [], privileged: false, cpu: 1, memoryGB: 1 });
    const where = await runtimeCommand(handle, 'cat .devstudio/runner-id; cat sample.txt', 5_000);
    assert.equal(where.stdout, runnerId + "\nsynthetic");
    const whereProxy = '"$' + '{HTTPS_PROXY#http://}"';
    const health = await runtimeCommand(handle, `printf 'GET /v1/models HTTP/1.1\\r\\nHost: api.openai.com\\r\\nConnection: close\\r\\n\\r\\n' |
      openssl s_client -CAfile /etc/ssl/certs/ca-certificates.crt -quiet -verify_return_error -verify_hostname api.openai.com -servername api.openai.com -proxy ${whereProxy} -connect api.openai.com:443`, 15_000);
    assert.match(health.stdout, /^HTTP\/1\.[01] 401\b/, health.stderr);
  } finally {
    if (handle) await adapter.release(handle);
    await runner.close();
    await run("docker", ["image", "rm", "devstudio/env:" + imageKey.slice(7, 19)]);
  }
});

test("a lost runner is fenced and a replacement resumes only the last received patch", { timeout: 90_000 }, async t => {
  const studio = await createPlatform({ dataDir: join(DATA, "resume-controller") });
  const runnerId = "checkpoint-runner";
  const runner = await startRunner(studio, runnerId, "native");
  t.after(async () => { await runner.close(); studio.stopHeartbeat(); });
  await runner.wait();
  const source = join(DATA, "resume-source");
  mkdirSync(source);
  await checkedGit(source, "init", "-q", "-b", "main");
  const repo = await studio.registerRepository(source);
  const initiative = await studio.createInitiative("Write a note", "Create notes.txt", [repo.id], "bootstrap", { test: "test -f notes.txt" });
  const plan = await studio.planInitiative(initiative.id);
  const work = plan.packages[0];
  work.spec.execution.fixture = { stepDelayMs: 1800, edits: [{ path: "notes.txt", content: "received before loss\n" }] };
  work.spec.scope = { writable: ["notes.txt"], protected: [] };
  studio.approvePlan(plan.id);
  const ex = await studio.engine.dispatch(plan.id, work.metadata.id, { harness: "fixture", runnerId });
  await waitFor(() => studio.ledger.query({ executionId: ex.executionId }).some(e => JSON.stringify(e.payload).includes("wrote notes.txt")) || ex.state === "Failed", 40_000, 30);
  assert.equal(ex.state, "Running", ex.error);
  await studio.engine.checkpointRemote(ex.executionId);
  const checkpoint = ex.checkpointRef!;
  assert.match(studio.store.state.checkpoints[checkpoint].currentDiff, /received before loss/);
  studio.remoteJobs.expire(runnerId, Date.now() + 60_000);
  assert.equal(ex.state, "Interrupted");
  assert.equal(studio.store.state.leases[ex.leaseId!].status, "superseded");
  await waitFor(() => studio.remoteJobs.available(runnerId), 8000, 20);
  const next = await studio.engine.resume(ex.executionId);
  await waitFor(() => ["Succeeded", "Failed", "Interrupted"].includes(next.state), 36_000, 40);
  assert.equal(next.state, "Succeeded", next.error);
  assert.ok(studio.ledger.query({ executionId: next.executionId }).some(e => JSON.stringify(e.payload).includes("already completed in prior attempt")));
  assert.equal(ex.checkpointRef, checkpoint);
});
