import { DATA } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { run } from "../packages/common/fsutil.ts";
import type { ManagedImage, PhysicalRuntimePlan, RunnerRegistration } from "../packages/contracts/index.ts";
import { Builds, buildRequest } from "../packages/managed-runtime/builds.ts";
import type { BuildRequest, ImageBuilder, PoolDriver, PoolInstance, PoolPolicy } from "../packages/managed-runtime/contracts.ts";
import { WorkerPool } from "../packages/managed-runtime/pool.ts";
import { pinInputs } from "../packages/managed-runtime/controller.ts";
import { DockerBuilder, resolveDockerImage } from "../adapters/runtime-docker/images.ts";
import { AcrBuilder } from "../adapters/cloud-azure/build.ts";
import { AzureScaleSet } from "../adapters/cloud-azure/pool.ts";
import { registerEnrollment } from "../apps/control-plane/src/managed-enrollment.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";

const platform = { os: "linux", architecture: "amd64" } as const;
const digest = "sha256:" + "a".repeat(64), daemonId = "sha256:" + "e".repeat(64);
const recipe = "FROM ubuntu:22.04 AS environment\nRUN echo locked\n";
const plan: PhysicalRuntimePlan = {
  id: "runtime", poolId: "builders", runnerId: "vm-test", runtime: "docker", platform, environmentDigest: digest,
  imageKey: digest, dependencyCacheKey: digest, reuseStrategy: "exact-image", cacheStatus: "miss", candidates: [],
  resources: { cpu: 1, memoryGB: 2, diskGB: 10, profile: "standard-implementation" }, estimatedProvisioningSeconds: 1,
  artifacts: [{ name: "Dockerfile", kind: "dockerfile", content: recipe }],
};
const pins = { "ubuntu:22.04": "approved.example.org/ubuntu@" + digest };
const prepared = pinInputs(plan, pins);
const request = buildRequest(prepared, "workspace/builders");
const image: ManagedImage = { builder: "acr:studio", buildId: "r1", logRef: "acr://studio/r1", reference: "studio.azurecr.io/env@" + digest,
  platform, recipeDigest: request.recipeDigest, environmentDigest: digest, builtAt: new Date().toISOString(), durationMs: 5 };
const result = (value: unknown, code = 0) => ({ code, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });

test("build identity binds the recipe, scope and architecture and only allows approved mirror digests", () => {
  assert.throws(() => pinInputs(plan, {}), /missing approved/);
  assert.match(request.recipe, /ubuntu@sha256:/);
  assert.equal(plan.artifacts[0].content, recipe);
  for (const changed of [
    buildRequest(prepared, "other/builders"),
    buildRequest({ ...prepared, platform: { ...platform, architecture: "arm64" } }, "workspace/builders"),
    buildRequest({ ...prepared, artifacts: [{ ...prepared.artifacts[0], content: recipe + "RUN echo change" }] }, "workspace/builders"),
  ]) assert.notEqual(changed.key, request.key);
});

test("Docker reference driver shares a cold build, reuses a warm tag, and checks the local platform", async () => {
  let built = 0;
  const docker: typeof run = async (_, args) => {
    if (args[0] === "build") { built++; return result(""); }
    return result(daemonId + " linux/amd64", built ? 0 : 1);
  };
  const builds = new Builds(new DockerBuilder(docker), undefined, 1);
  const local = { ...request, localTag: "studio/local:test" };
  assert.deepEqual(await Promise.all([builds.get(local), builds.get(local)]), [daemonId, daemonId]);
  assert.equal(await builds.get(local), daemonId);
  assert.equal(built, 1);
  await assert.rejects(builds.get({ ...local, platform: { ...platform, architecture: "arm64" } }), /platform/);
});

test("provider run journal resumes after a lost poll response and only the last waiter cancels", async () => {
  let submitted = 0, cancelled = 0, polls = 0;
  const driver: ImageBuilder = {
    lookup: async () => undefined,
    submit: async () => String(++submitted),
    cancel: async () => { cancelled++; },
    status: async id => {
      if (++polls === 1) throw new Error("response lost");
      return id === "1" ? { state: "succeeded", image } : { state: "pending" };
    },
  };
  const journal = join(DATA, "builds");
  await assert.rejects(new Builds(driver, journal).get(request), /lost/);
  assert.deepEqual(await new Builds(driver, journal).get(request), image);
  assert.equal(submitted, 1);
  const builds = new Builds(driver, journal, 1);
  const a = new AbortController(), b = new AbortController();
  const first = builds.get(request, a.signal), second = builds.get(request, b.signal);
  await delay(5);
  a.abort();
  await assert.rejects(first, /abort/i);
  assert.equal(cancelled, 0);
  b.abort();
  await assert.rejects(second, /abort/i);
  assert.equal(cancelled, 1);
  assert.deepEqual(readdirSync(journal), []);
});

test("ACR submits a recipe-only context, signs its run output, verifies warm hits and rejects substituted manifests", async () => {
  const run = { runId: "r1", status: "Succeeded", platform, createTime: "2026-01-01T00:00:00Z", finishTime: "2026-01-01T00:01:00Z",
    outputImages: [{ registry: "studio.azurecr.io", repository: "env", tag: request.key, digest }] };
  let warm = false, signed = 0, verified = 0, directory = "", observed = digest;
  const driver = new AcrBuilder({ registry: "studio", repository: "env", builderConfigDir: "/worker/build", publicKey: "image.pub", signingKey: "key" },
    async (command, args, opts) => {
      assert.equal(opts?.env?.AZURE_CONFIG_DIR, "/worker/build");
      if (command === "cosign") {
        assert.equal(args.at(-1), image.reference);
        if (args[0] === "sign") signed++;
        else verified++;
        return result("");
      }
      if (args.includes("list-runs")) return result(warm ? [run] : []);
      if (args.includes("build")) {
        directory = args[args.indexOf("--registry") - 1];
        assert.deepEqual(readdirSync(directory), ["Dockerfile"]);
        assert.equal(readFileSync(join(directory, "Dockerfile"), "utf8"), request.recipe);
        warm = true;
        return result({ runId: "r1" });
      }
      if (args.includes("show-run")) return result(run);
      if (args.includes("show-metadata")) return result({ ...platform, digest: observed, mediaType: "application/vnd.oci.image.manifest.v1+json" });
      throw new Error("unexpected command");
    });
  const builds = new Builds(driver);
  const [one, two] = await Promise.all([builds.get(request), builds.get(request)]);
  assert.equal(one.reference, image.reference);
  assert.deepEqual(one, two);
  assert.ok(directory && !existsSync(directory));
  assert.deepEqual(await builds.get(request), one);
  assert.deepEqual([signed, verified], [1, 2]);
  observed = daemonId;
  await assert.rejects(builds.get(request), /mismatch/);
});

test("execution and fresh verification pull the signed digest on independent workers and reject drift", async () => {
  const managed = { ...prepared, managedImage: image };
  let pull = 0;
  const command: typeof run = async (cmd, args) => {
    if (cmd === "cosign") return result("");
    if (args[0] === "pull") { pull++; assert.equal(args.at(-1), image.reference); return result(""); }
    return result(daemonId + " linux/amd64");
  };
  assert.equal(await resolveDockerImage(managed, undefined, command, "public"), daemonId);
  assert.equal(await resolveDockerImage(managed, daemonId, command, "public"), daemonId);
  assert.equal(pull, 2);
  await assert.rejects(resolveDockerImage(managed, digest, command, "public"), /differs/);
  await assert.rejects(resolveDockerImage(managed, undefined, async () => result("", 1), "public"), /signature/);
  await assert.rejects(resolveDockerImage(prepared, undefined, command, "public"), /signed image/);
  await assert.rejects(resolveDockerImage({ ...managed, managedImage: { ...image, recipeDigest: daemonId } }, undefined, command, "public"), /approved/);
});

const policy: PoolPolicy = { poolId: "builders", workspaceId: "default", maxWorkers: 2, idleMs: 60_000, lifetimeMs: 3_600_000,
  startupMs: 600_000, platform, trust: "standard" };
const vm: PoolInstance = { id: "1", vmId: "one", createdAt: Date.now(), state: "ready" };
const worker: RunnerRegistration = { runnerId: "vm-one", poolId: "builders", managedImages: true, runtimes: ["docker"], platform,
  jobTransport: "pull-v1", securityProfiles: ["standard"], networkProfiles: ["restricted"], status: "ready", lastHeartbeat: new Date().toISOString(),
  capacity: { cpu: 4, diskGB: 50, memoryGB: 12 }, hardwareCapabilities: [], installedComponents: [], cachedImages: [] };

test("zero capacity, attested enrollment, heartbeat, lost VM, drain and scoped quota", async () => {
  let desired = 0, instances: PoolInstance[] = [], busy = false, online = false;
  const driver: PoolDriver = {
    observe: async () => ({ desired, instances }),
    scale: async n => { desired = n; },
    remove: async ids => { instances = instances.filter(i => !ids.includes(i.id)); desired = instances.length; },
    authenticate: async proof => ({ vmId: "one", expiresAt: proof === "stale" ? 1 : Date.now() + 30_000 }),
  };
  const pool = new WorkerPool(policy, driver, { busy: () => busy, online: () => online, runners: () => [worker] });
  await pool.reconcile(1);
  assert.equal(desired, 1);
  await assert.rejects(pool.reconcile(3), /quota/);
  await assert.rejects(pool.ensureCapacity("other"), /outside/);
  instances = [vm];
  await pool.reconcile();
  assert.match(pool.unavailable(worker)!, /enrollment/);
  assert.equal(await pool.enroll("stale", pool.challenge().nonce), undefined);
  const app = Fastify();
  await registerEnrollment(app, pool);
  installAccess(app, parseCredentials([{ id: "human", role: "viewer", token: "v".repeat(40) }]), undefined, pool.authenticate.bind(pool));
  app.post("/api/runners/:id/heartbeat", async req => req.studioIdentity);
  const post = (payload: object) => app.inject({ method: "POST", url: "/api/runners/enroll", payload });
  try {
    const { nonce } = (await post({})).json();
    const response = await post({ nonce, proof: "fresh" });
    assert.equal(response.statusCode, 200);
    const { token } = response.json();
    assert.equal((await post({ nonce, proof: "fresh" })).statusCode, 403);
    const headers = { authorization: "Bearer " + token };
    const heartbeat = (id: string) => app.inject({ method: "POST", url: "/api/runners/" + id + "/heartbeat", headers });
    assert.equal((await heartbeat("other")).statusCode, 403);
    assert.equal((await heartbeat(worker.runnerId)).statusCode, 200);
    assert.match(pool.unavailable(worker)!, /heartbeat/);
    online = true;
    assert.equal(await pool.ensureCapacity("default"), worker.runnerId);
    assert.ok(pool.unavailable({ ...worker, securityProfiles: ["dedicated"] }));
    assert.ok(pool.unavailable({ ...worker, managedImages: false }));
    busy = true;
    instances = [{ ...vm, createdAt: Date.now() - policy.lifetimeMs }];
    await pool.reconcile();
    assert.match(pool.unavailable(worker)!, /draining/);
    assert.equal(instances.length, 1);
    busy = false;
    await pool.reconcile();
    assert.equal(instances.length, 0);
    assert.equal((await heartbeat(worker.runnerId)).statusCode, 401);
    await pool.reconcile(1);
    assert.equal(desired, 1);
  } finally { await app.close(); }
});

test("VMSS admits the pinned image only in the configured region", async () => {
  const config = { subscription: "test", region: "eastus", resourceGroup: "pilot", scaleSet: "workers", imageVersion: "/subscriptions/123/images/1", caFile: "/ca" };
  const driver = new AzureScaleSet(config, async (_, args) => args.includes("show") ? result({ sku: { capacity: 1 }, location: "eastus" }) :
    result([{ instanceId: "1", vmId: "one", timeCreated: new Date().toISOString(), latestModelApplied: true, provisioningState: "Succeeded",
      storageProfile: { imageReference: { id: "/subscriptions/123/images/2" } }, instanceView: { statuses: [{ code: "PowerState/running" }] } }]));
  assert.equal((await driver.observe()).instances[0].state, "starting");
  assert.equal(await driver.authenticate("invalid", "1234567890"), undefined);
});

test("mature workers can re-enroll after controller restart and recover from a short outage", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let online = false;
  const removed: string[] = [];
  const mature = { ...vm, createdAt: now - 2 * policy.startupMs };
  const driver: PoolDriver = {
    observe: async () => ({ desired: 1, instances: [mature] }),
    scale: async () => assert.fail("should reuse warm worker"),
    remove: async ids => { removed.push(...ids); },
    authenticate: async () => ({ vmId: mature.vmId, expiresAt: now + 180_000 }),
  };
  const pool = new WorkerPool(policy, driver, { busy: () => false, online: () => online,
    runners: () => [{ ...worker, lastHeartbeat: new Date(now).toISOString() }] });
  await pool.reconcile();
  now += 120_000;
  await pool.reconcile();
  assert.deepEqual(removed, []);
  assert.ok(await pool.enroll("fresh", pool.challenge().nonce));
  online = true;
  await pool.reconcile();
  assert.equal(await pool.ensureCapacity("default"), worker.runnerId);
  online = false;
  await pool.reconcile();
  now += policy.idleMs + 1;
  online = true;
  await pool.reconcile();
  assert.deepEqual(removed, []);
  online = false;
  await pool.reconcile();
  now += policy.startupMs;
  await pool.reconcile();
  assert.deepEqual(removed, [mature.id]);
});

test("proof expiry, slow challenges, revocation and ticket rotation bound access independently of inventory refresh", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let state: PoolInstance["state"] = "ready";
  const driver: PoolDriver = {
    observe: async () => ({ desired: 1, instances: [{ ...vm, state }] }),
    scale: async () => {}, remove: async () => {},
    authenticate: async proof => {
      if (proof === "slow") now += 60_001;
      return { vmId: vm.vmId, expiresAt: proof === "invalid" ? Infinity : now + 50_000 };
    },
  };
  const pool = new WorkerPool(policy, driver, { busy: () => false, online: () => true, runners: () => [worker] });
  await pool.reconcile();
  const grant = (proof: string) => pool.enroll(proof, pool.challenge().nonce);
  assert.equal(await grant("slow"), undefined);
  assert.equal(await grant("invalid"), undefined);
  await pool.reconcile();
  const first = (await grant("fresh"))!;
  const allowed = (token: string) => !!pool.authenticate("Bearer " + token);
  assert.equal(first.expiresAt, now + 50_000);
  now += 15_000;
  const second = (await grant("renew"))!;
  assert.ok(allowed(first.token) && allowed(second.token));
  now += 10_001;
  assert.equal(allowed(first.token), false);
  assert.ok(allowed(second.token));
  now = second.expiresAt;
  await pool.reconcile();
  assert.equal(allowed(second.token), false);
  const third = (await grant("fresh"))!;
  assert.ok(allowed(third.token));
  state = "starting";
  await pool.reconcile();
  state = "ready";
  await pool.reconcile();
  assert.equal(allowed(third.token), false);
});

test("Azure IMDS checks a real CMS signature, signer name, subscription and challenge offline", async t => {
  const version = await run("openssl", ["version"]);
  if (!version.stdout.includes("OpenSSL 3.")) return t.skip("OpenSSL 3 required to generate test certificates");
  async function openssl(...args: string[]) {
    const result = await run("openssl", args, { cwd: DATA });
    assert.equal(result.code, 0, result.stderr);
  }
  await openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "key.pem", "-out", "cert.pem", "-days", "1",
    "-subj", "/CN=fixture", "-addext", "subjectAltName=DNS:eastus.metadata.azure.com");
  const nonce = "9876543210";
  const timeStamp = { createdOn: new Date(Date.now() - 5000).toISOString(), expiresOn: new Date(Date.now() + 30_000).toISOString() };
  writeFileSync(join(DATA, "document"), JSON.stringify({ nonce, vmId: vm.vmId, subscriptionId: "example", timeStamp }));
  await openssl("cms", "-sign", "-binary", "-nodetach", "-in", "document", "-signer", "cert.pem", "-inkey", "key.pem",
    "-outform", "DER", "-out", "proof");
  const cfg = { subscription: "example", region: "eastus", resourceGroup: "pilot", scaleSet: "workers",
    imageVersion: "/subscriptions/123/images/1", caFile: join(DATA, "cert.pem") };
  const proof = readFileSync(join(DATA, "proof"));
  const encoded = proof.toString("base64");
  const driver = new AzureScaleSet(cfg);
  assert.equal((await driver.authenticate(encoded, nonce))?.vmId, vm.vmId);
  assert.equal(await driver.authenticate(encoded, "0123456789"), undefined);
  assert.equal(await new AzureScaleSet({ ...cfg, subscription: "different" }).authenticate(encoded, nonce), undefined);
  assert.equal(await new AzureScaleSet({ ...cfg, region: "westus" }).authenticate(encoded, nonce), undefined);
  proof[proof.length - 1] ^= 1;
  assert.equal(await driver.authenticate(proof.toString("base64"), nonce), undefined);
});
