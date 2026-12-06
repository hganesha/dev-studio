import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import Fastify from "fastify";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { pollJobs, RunnerWorker } from "../apps/runner-daemon/src/worker.ts";
import { packageKey } from "../packages/persistence/store.ts";
import { toolGrant } from "../packages/studio-tools/registry.ts";

type Studio = Awaited<ReturnType<typeof createPlatform>>;

async function expectRelayBlock(studio: Studio, runnerId: string, runtime: "remote" | "docker") {
  const [repo] = await studio.bootstrapFixtures(["node-service"]);
  const task = await studio.createInitiative("Test Studio tool placement", "Add a greeting helper", [repo.id], "demo");
  const plan = await studio.planInitiative(task.id);
  const work = plan.packages[0];
  work.spec.execution.maxAttempts = 1;
  work.spec.execution.resources = { cpu: 1, memoryGB: 1 };
  work.spec.toolGrants = [toolGrant("package.get_spec")];
  studio.approvePlan(plan.id);
  const ex = await studio.engine.dispatch(plan.id, work.metadata.id, { harness: "fixture", runnerId });
  await waitFor(() => ["Failed", "Succeeded", "Running"].includes(ex.state), 30_000, 20);
  assert.equal(ex.state, "Failed", ex.error);
  assert.equal(ex.placement?.runtime, runtime, ex.error);
  assert.equal(ex.placement?.runnerId, runnerId);
  assert.match(ex.blocked?.reasons.join(" ") ?? "", /no relay/i, ex.error);
  assert.equal(studio.store.state.packageStates[packageKey(plan.id, work.metadata.id)].state, "Blocked");
  assert.equal(studio.store.state.environments[ex.environmentId!].state, "Released");
  assert.equal(ex.workspaceId, undefined, "a known missing relay blocks before provisioning");
  assert.equal(ex.leaseId, undefined);
  assert.equal(ex.sessionId, undefined);
  assert.deepEqual(ex.tools?.invocations, []);
  assert.deepEqual(ex.tools?.attached, []);
  assert.equal(studio.ledger.query({ executionId: ex.executionId, type: "agent.execution.started" }).length, 0);
}

test("a live authenticated pull runner cannot receive a required Studio tool without a relay", { timeout: 60_000 }, async t => {
  const studio = await createPlatform({ dataDir: join(DATA, "pull") });
  const runnerId = "mcp-pull";
  const token = "synthetic-loopback-only-for-tool-placements";
  const api = Fastify({ forceCloseConnections: true });
  installAccess(api, parseCredentials([{ id: runnerId, runnerId, role: "runner", token }]));
  await registerRoutes(api, studio);
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  const post = async (path: string, body: unknown) => {
    const response = await fetch(address + "/api" + path, {
      method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    });
    if (!response.ok) throw new Error("runner endpoint refused " + path + " (" + response.status + ")");
    return response.json();
  };
  const stop = new AbortController();
  let jobs: Promise<void> | undefined;
  t.after(async () => { stop.abort(); await jobs; await api.close(); });
  await post("/runners/register", { ...studio.local, runnerId, poolId: "tool-test", jobTransport: "pull-v1" });
  jobs = pollJobs(new RunnerWorker(runnerId, "native"), runnerId, post, stop.signal);
  await waitFor(() => studio.remoteJobs.available(runnerId), 8_000, 20);
  await expectRelayBlock(studio, runnerId, "remote");
});

test("a required Studio tool blocks on a discovered Docker runner before the image build", {
  skip: process.env.DEVSTUDIO_TEST_TOOLS_DOCKER !== "1" && "set DEVSTUDIO_TEST_TOOLS_DOCKER=1 with Docker running",
  timeout: 60_000,
}, async () => {
  const studio = await createPlatform({ dataDir: join(DATA, "docker") });
  assert.ok(studio.dockerCaps.available, studio.dockerCaps.reason);
  await expectRelayBlock(studio, studio.local.runnerId + "-docker", "docker");
});
