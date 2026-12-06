import { DATA, waitFor } from "./helpers.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import Fastify from "fastify";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { pollJobs, RunnerWorker } from "../apps/runner-daemon/src/worker.ts";
import { checkedGit } from "../packages/common/fsutil.ts";
import { RUNNER_JOB_VERSION, RUNNER_LOSS_MS, type RunnerJob } from "../packages/runner-transport/jobs.ts";
import { toolGrant } from "../packages/studio-tools/registry.ts";

const runnerId = "studio-pull";
const token = "synthetic-pull-runner-restricted-identity";
const foreign = "synthetic-other-runner-restricted-identity";
const terminal = (state: string) => ["Failed", "Succeeded", "Cancelled", "Interrupted"].includes(state);

async function setup(t: TestContext, name: string, version = RUNNER_JOB_VERSION, runtime: "native" | "docker" = "native") {
  const studio = await createPlatform({ dataDir: join(DATA, name) });
  const api = Fastify({ forceCloseConnections: true });
  installAccess(api, parseCredentials([{ id: runnerId, runnerId, role: "runner", token },
    { id: "other", runnerId: "other", role: "runner", token: foreign }]));
  await registerRoutes(api, studio);
  const origin = await api.listen({ host: "127.0.0.1", port: 0 });
  const stop = new AbortController();
  const jobs: RunnerJob[] = [];
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const request = (path: string, body: unknown, identity = token) => fetch(origin + "/api" + path, {
    method: "POST", headers: { authorization: "Bearer " + identity, "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  const post = async (path: string, body: unknown) => {
    if (path.endsWith("/claim")) body = { ...body as object, jobVersion: version };
    if (path.includes("/tools/")) calls.push({ path, body: body as Record<string, unknown> });
    const response = await request(path, body);
    if (!response.ok) throw new Error("runner API returned " + response.status);
    const result = await response.json();
    if (result.job) jobs.push(result.job);
    return result;
  };
  const registration = runtime === "docker" ? studio.store.state.runners[studio.local.runnerId + "-docker"] : studio.local;
  assert.ok(registration, studio.dockerCaps.reason);
  await post("/runners/register", { ...registration, runnerId, poolId: "tool-test", jobTransport: "pull-v1" });
  const polling = pollJobs(new RunnerWorker(runnerId, runtime), runnerId, post, stop.signal);
  t.after(async () => { stop.abort(); await polling; await api.close(); });
  await waitFor(() => studio.remoteJobs.available(runnerId), 8_000, 25);

  async function dispatch(label: string, required = true, hangSeconds?: number) {
    const dir = join(DATA, name + "-" + label);
    mkdirSync(dir);
    await checkedGit(dir, "init", "-q", "-b", "main");
    const repo = await studio.registerRepository(dir);
    const task = await studio.createInitiative("Write a note", "Create notes.txt", [repo.id], "bootstrap", { test: "test -f notes.txt" });
    const plan = await studio.planInitiative(task.id);
    const work = plan.packages[0];
    work.spec.toolGrants = [toolGrant("package.get_spec"), toolGrant("contract.get_schema")].map(g => ({ ...g, required }));
    work.spec.execution.maxAttempts = 1;
    work.spec.execution.resources = { cpu: 1, memoryGB: 1 };
    work.spec.execution.fixture = { stepDelayMs: 200, hangSeconds, edits: [{ path: "notes.txt", content: "ok\n" }] };
    work.spec.scope = { writable: ["notes.txt"], protected: [] };
    studio.approvePlan(plan.id);
    const ex = await studio.engine.dispatch(plan.id, work.metadata.id, { harness: "fixture", runnerId });
    t.after(async () => { if (!terminal(ex.state)) await studio.engine.cancel(ex.executionId); });
    return ex;
  }
  return { studio, jobs, calls, request, dispatch };
}

for (const mode of ["cli", "acp"]) test("authenticated pull runner probes and calls Studio tools on fixture." + mode,
  { timeout: 75_000 }, async t => {
    const prior = process.env.DEVSTUDIO_HARNESS_INTEGRATION;
    process.env.DEVSTUDIO_HARNESS_INTEGRATION = "fixture:" + mode;
    t.after(() => {
      if (prior === undefined) delete process.env.DEVSTUDIO_HARNESS_INTEGRATION;
      else process.env.DEVSTUDIO_HARNESS_INTEGRATION = prior;
    });
    const { studio, jobs, calls, request, dispatch } = await setup(t, mode);
    const ex = await dispatch("with-tools");
    await waitFor(() => terminal(ex.state), 55_000, 50);
    assert.equal(ex.state, "Succeeded", ex.error);
    assert.equal(ex.integration?.id, "fixture." + mode);
    assert.equal(ex.tools?.attached[0]?.relay, "runner");
    assert.equal(ex.tools?.attached[0]?.probe.ok, true);
    assert.deepEqual(ex.tools?.invocations.map(i => i.tool).sort(), ["contract.get_schema", "package.get_spec"]);
    assert.ok(ex.tools?.invocations.every(i => i.outcome === "succeeded" && i.manifestDigest === ex.tools?.manifestDigest));
    const setupJob = jobs.find(j => j.operation === "prepareTools");
    assert.equal(setupJob?.v, 3);
    const launch = jobs.find(j => j.operation === "launch");
    assert.equal(launch?.v, 3);
    assert.deepEqual(launch?.input.toolManifest, setupJob?.input);
    assert.equal(setupJob?.input.manifestDigest, ex.tools?.manifestDigest);
    assert.ok(setupJob?.input.tools.every(tool => Object.keys(tool).sort().join() === "id,schemaDigest"));
    const call = calls.find(c => c.body.op === "call")!;
    assert.equal(calls[0].body.jobId, setupJob?.id);
    assert.equal(call.body.jobId, launch?.id);
    assert.equal((await request(call.path, call.body)).status, 403, "released assignments stay revoked");
    if (mode === "acp") {
      const inputs = jobs.flatMap(j => j.operation === "input" && j.input.text ? [JSON.parse(j.input.text)] : []);
      const servers = inputs.find(i => i.method === "session/new")?.params.mcpServers;
      assert.deepEqual(servers, [{ name: "studio", command: "devstudio-mcp", args: [], env: [] }]);
    }
    const records = JSON.stringify([jobs, calls, ex, studio.ledger.query({ executionId: ex.executionId }),
      studio.artifacts.getJson(ex.evidenceRef!)]);
    assert.doesNotMatch(records, /DEVSTUDIO_TOOL_|ds-mcp-|broker\.sock|channel\.json|Bearer |synthetic-pull-runner-restricted-identity/);
  });

test("a pull runner attaches both tools inside its Docker runtime", {
  skip: process.env.DEVSTUDIO_TEST_DOCKER !== "1" && "set DEVSTUDIO_TEST_DOCKER=1 with Docker running", timeout: 360_000,
}, async t => {
  const { dispatch, calls } = await setup(t, "docker", RUNNER_JOB_VERSION, "docker");
  const ex = await dispatch("with-tools");
  await waitFor(() => terminal(ex.state), 340_000, 100);
  assert.equal(ex.state, "Succeeded", ex.error);
  assert.equal(ex.tools?.attached[0]?.relay, "runner");
  assert.deepEqual(ex.tools?.invocations.filter(i => i.outcome === "succeeded").map(i => i.tool).sort(),
    ["contract.get_schema", "package.get_spec"]);
  assert.doesNotMatch(JSON.stringify([calls, ex]), /DEVSTUDIO_TOOL_|ds-mcp-|broker\.sock|channel\.json|Bearer /);
});

test("a v2 runner blocks required tools before provisioning and runs optional grants without them", { timeout: 70_000 }, async t => {
  const { jobs, dispatch, calls } = await setup(t, "legacy", 2);
  const blocked = await dispatch("required");
  await waitFor(() => terminal(blocked.state), 25_000, 50);
  assert.match(blocked.blocked?.reasons.join(" ") ?? "", /upgrade the runner to use Studio tools/i, blocked.error);
  assert.equal(blocked.sessionId, undefined);
  assert.equal(jobs.length, 0);
  const optional = await dispatch("optional", false);
  await waitFor(() => terminal(optional.state), 35_000, 50);
  assert.equal(optional.state, "Succeeded", optional.error);
  assert.deepEqual(optional.tools?.attached, []);
  assert.deepEqual(calls, []);
  assert.ok(jobs.some(job => job.operation === "launch" && job.v === 2));
  assert.ok(jobs.every(job => (job.v ?? 1) <= 2));
});

test("the relay denies foreign identities, stale scope and arbitrary routes, and runner loss revokes the assignment", { timeout: 65_000 }, async t => {
  const { studio, calls, request, dispatch } = await setup(t, "loss");
  const ex = await dispatch("scope", true, 30);
  await waitFor(() => ex.tools?.invocations.length === 2 || terminal(ex.state), 35_000, 40);
  assert.equal(ex.state, "Running", ex.error);
  const { path, body } = calls.find(c => c.body.op === "call")!;
  assert.equal((await request(path, body, foreign)).status, 403);
  assert.equal((await request(path.replace(ex.executionId, "EXEC-OTHER"), body)).status, 403);
  for (const changed of [{ jobId: calls[0].body.jobId }, { jobId: "another-job" }, { epoch: "previous-controller" }, { leaseId: "another-lease" },
    { fencingToken: Number(body.fencingToken) + 1 }, { manifestDigest: "another-grant" }, { callback: "https://example.invalid" }]) {
    assert.equal((await request(path, { ...body, ...changed })).status, 403);
  }
  assert.equal(ex.tools?.invocations.filter(i => i.outcome === "denied").length, 8);
  assert.ok(studio.ledger.query({ type: "control-plane.operation" }).some(event => event.runnerId === "other"));
  studio.remoteJobs.expire(runnerId, Date.now() + RUNNER_LOSS_MS + 1);
  const lost = studio.ledger.query({ type: "runner.lost" });
  assert.equal(lost.length, 1);
  assert.deepEqual(lost[0].payload, { runnerId, executionIds: [ex.executionId] });
  await waitFor(() => studio.remoteJobs.available(runnerId), 5000, 50);
  assert.equal((await request(path, body)).status, 403, "reconnecting cannot revive a lost assignment");
  if (!terminal(ex.state)) await studio.engine.cancel(ex.executionId);
});

test("restart reconciliation restores a running execution without reissuing its runner channel", { timeout: 75_000 }, async t => {
  const { studio, calls, dispatch, request } = await setup(t, "restart");
  const ex = await dispatch("before", true, 30);
  await waitFor(() => ex.tools?.invocations.length === 2 || terminal(ex.state), 35_000, 40);
  assert.equal(ex.state, "Running", ex.error);
  const { path, body } = calls.find(c => c.body.op === "call")!;

  // Snapshot the persisted controller state while the agent is running, then stop the original worker.
  const dataDir = join(DATA, "recovered");
  mkdirSync(dataDir);
  copyFileSync(studio.store.path, join(dataDir, basename(studio.store.path)));
  await studio.engine.cancel(ex.executionId);
  await waitFor(() => terminal(ex.state), 15_000, 40);
  assert.equal((await request(path, body)).status, 403);

  const fresh = await createPlatform({ dataDir });
  const api = Fastify();
  installAccess(api, parseCredentials([{ id: runnerId, runnerId, role: "runner", token }]));
  await registerRoutes(api, fresh);
  t.after(() => api.close());
  const recovered = fresh.store.state.executions[ex.executionId];
  assert.equal(recovered.state, "Interrupted");
  assert.equal(fresh.store.state.leases[ex.leaseId!].status, "superseded");
  const headers = { authorization: "Bearer " + token };
  const claim = await api.inject({ method: "POST", url: "/api/runners/" + runnerId + "/jobs/claim",
    headers, payload: { epoch: body.epoch, jobVersion: RUNNER_JOB_VERSION } });
  assert.equal(claim.statusCode, 200);
  assert.notEqual(claim.json().epoch, body.epoch);
  for (const epoch of [body.epoch, claim.json().epoch]) {
    const replay = await api.inject({ method: "POST", url: "/api" + path, headers, payload: { ...body, epoch } });
    assert.equal(replay.statusCode, 403);
  }
  assert.equal(recovered.tools?.invocations.length, 2);
});
