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
import { RunnerJobs } from "../packages/runner-transport/jobs.ts";
import { runtimeCommand } from "../packages/verification-engine/runtime.ts";
import { PullRuntimeAdapter } from "../adapters/runtime-remote/transport.ts";
import type { PhysicalRuntimePlan, RuntimeHandle } from "../packages/contracts/index.ts";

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
