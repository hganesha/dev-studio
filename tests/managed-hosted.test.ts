import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";
import { AzureScaleSet } from "../adapters/cloud-azure/pool.ts";
import { registerEnrollment } from "../apps/control-plane/src/managed-enrollment.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { RUNNER_JOB_VERSION } from "../packages/runner-transport/jobs.ts";
import { ALICE, connectedStudio } from "./github-fixture.ts";

test("hosted approval scales from zero and only accepts a live attested worker matching its pool", async t => {
  const platform = { os: "linux", architecture: "amd64" };
  const poolId = "builders", runnerId = "vm-one";
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  const config = join(DATA, "managed.json");
  writeFileSync(config, JSON.stringify({
    provider: "azure",
    policy: { poolId, workspaceId: "default", maxWorkers: 2, idleMs: 60_000, startupMs: 15_000,
      lifetimeMs: 3_600_000, platform, trust: "standard" },
    build: { registry: "studio", repository: "env", builderConfigDir: join(DATA, "builder"), publicKey: "image.pub", signingKey: "key" },
    pool: { subscription: "test", region: "eastus", resourceGroup: "pilot", scaleSet: "workers", imageVersion: "/subscriptions/123/images/1", caFile: "/ca" },
    pins: { "ubuntu:22.04": "registry.example.org/ubuntu@sha256:" + "a".repeat(64) },
  }));
  Object.assign(process.env, { DEVSTUDIO_MANAGED_CONFIG: config, DEVSTUDIO_HOSTED: "1",
    DEVSTUDIO_AUTH_FILE: join(DATA, "access"), DEVSTUDIO_PUBLIC_ORIGIN: "https://controller.example" });
  const scales: number[] = [];
  t.mock.method(AzureScaleSet.prototype, "observe", async () => ({ desired: scales.at(-1) ?? 0,
    instances: scales.length ? [{ id: "1", vmId: "one", createdAt: Date.now(), state: "ready" }] : [] }));
  t.mock.method(AzureScaleSet.prototype, "scale", async (n: number) => { scales.push(n); });
  t.mock.method(AzureScaleSet.prototype, "remove", async () => assert.fail("unexpected scale-in"));
  t.mock.method(AzureScaleSet.prototype, "authenticate", async (proof: string) => ({ vmId: proof, expiresAt: Date.now() + 60_000 }));
  const { p, connection } = await connectedStudio(join(DATA, "hosted"), { hosted: true });
  const app = Fastify();
  t.after(async () => { p.stopHeartbeat(); await app.close(); });
  const pool = p.managedPool!;
  await registerEnrollment(app, pool);
  const admin = "a".repeat(32), fixed = "f".repeat(32);
  installAccess(app, parseCredentials([{ id: "admin", role: "admin", token: admin },
    { id: "worker", role: "runner", runnerId, token: fixed }]), undefined, pool.authenticate.bind(pool));
  await registerRoutes(app, p);
  const post = (path: string, payload: object, token?: string) => app.inject({ method: "POST", url: "/api/" + path, payload,
    headers: token ? { authorization: "Bearer " + token } : {} });
  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  const task = await p.createInitiative("Managed", "Create a note", [binding.repositoryId], "feature", { test: "exit 0" });
  const plan = await p.planInitiative(task.id);
  for (const wp of plan.packages) {
    wp.spec.execution.preferredHarness = "fixture";
    wp.spec.execution.resources = { cpu: 1, memoryGB: 1 };
  }
  const approving = post("plans/" + plan.id + "/approve", {}, admin).then(response => response);
  await waitFor(() => !!scales.length, 3000);
  assert.equal(plan.approved, false);
  await pool.reconcile();
  const enroll = async (proof: string) => post("runners/enroll", { proof, nonce: (await post("runners/enroll", {})).json().nonce });
  assert.equal((await enroll("other")).statusCode, 403);
  const { token } = (await enroll("one")).json();
  assert.ok(token);
  const worker = { runnerId, poolId, managedImages: true, runtimes: ["docker"], platform, jobTransport: "pull-v1",
    securityProfiles: ["standard"], networkProfiles: ["approved-registry", "restricted"], status: "ready",
    capacity: { cpu: 4, diskGB: 50, memoryGB: 12 }, hardwareCapabilities: [], installedComponents: [], cachedImages: [] };
  const register = (credential: string, patch: object = {}) => post("runners/register", { ...worker, ...patch }, credential);
  assert.equal((await register(admin)).statusCode, 403);
  assert.equal((await register(fixed)).statusCode, 401);
  for (const patch of [{ runnerId: "vm-other" }, { poolId: "other" }, { runtimes: ["docker", "native"] },
    { securityProfiles: ["dedicated"] }, { platform: { os: "linux", architecture: "arm64" } }, { managedImages: false }]) {
    assert.equal((await register(token, patch)).statusCode, 403, JSON.stringify(patch));
  }
  assert.deepEqual(p.runnerInventory(), []);
  assert.equal((await register(token)).statusCode, 200);
  assert.match(p.runnerInventory()[0].executionUnavailable!, /channel/);
  assert.equal((await post("runners/" + runnerId + "/jobs/claim", { jobVersion: RUNNER_JOB_VERSION }, token)).statusCode, 200);
  const result = await approving;
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(plan.executionTarget?.runnerId, runnerId);
  assert.equal(await pool.ensureCapacity("default"), runnerId);
  assert.deepEqual(scales, [1]);
});
