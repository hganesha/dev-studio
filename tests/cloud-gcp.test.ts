import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, SignJWT } from "jose";
import { CloudBuild } from "../adapters/cloud-gcp/build.ts";
import { GcePool } from "../adapters/cloud-gcp/pool.ts";
import { audience, type GoogleRequest } from "../adapters/cloud-gcp/google.ts";
import type { BuildRequest } from "../packages/managed-runtime/contracts.ts";

const project = "studio-example";
const workerAccount = "studio-runner@" + project + ".iam.gserviceaccount.com";
const origin = "https://studio.example.org";
const digest = "sha256:" + "1".repeat(64);

test("Cloud Build sends only a pinned recipe and validates provenance and signatures on warm and cold paths", async () => {
  const config = { region: "us-central1", project, repository: "environments", builderImage: "mirror.example/docker@" + digest,
    buildAccount: "studio-build@" + project + ".iam.gserviceaccount.com", signingKey: "test-key", publicKey: "test.pub" };
  const request: BuildRequest = { recipe: "FROM example/image@" + digest, key: "a".repeat(64),
    recipeDigest: digest, environmentDigest: digest, platform: { os: "linux", architecture: "amd64" } };
  let build: any;
  let cancelled = false;
  const api: GoogleRequest = async (url, body) => {
    if (url.endsWith(":cancel")) { cancelled = true; return {}; }
    if (url.endsWith("/builds") && body) {
      build = { ...body, id: "job-1", status: "WORKING", logUrl: "https://example.org/log",
        startTime: "2026-01-01T00:00:00Z", finishTime: "2026-01-01T00:01:00Z" };
      return { metadata: { build } };
    }
    if (url.includes("filter=")) return { builds: build ? [build] : [] };
    return build;
  };
  const actions: string[] = [];
  let valid = true;
  const driver = new CloudBuild(config, api, async (tool, args) => {
    assert.equal(tool, "cosign");
    actions.push(args[0]);
    return { code: valid ? 0 : 1, stdout: "", stderr: "" };
  });
  assert.equal(await driver.lookup(request), undefined);
  const id = await driver.submit(request);
  assert.equal(build.source, undefined);
  assert.equal((await driver.status(id, request)).state, "pending");
  await assert.rejects(driver.lookup(request), /already pending/);
  build.status = "SUCCESS";
  build.results = { images: [{ name: build.images[0], digest }] };
  const result = await driver.status(id, request);
  assert.equal(result.state, "succeeded");
  assert.equal(result.image.durationMs, 60000);
  assert.equal((await driver.lookup(request))?.reference, result.image.reference);
  assert.deepEqual(actions, ["sign", "verify", "verify"]);
  valid = false;
  await assert.rejects(driver.lookup(request), /signature/);
  build.steps[0].args = ["different"];
  await assert.rejects(driver.status(id, request), /provenance/);
  await assert.rejects(driver.submit({ ...request, platform: { os: "linux", architecture: "arm64" } }), /amd64/);
  await driver.cancel(id);
  assert.ok(cancelled);
});

test("GCE enrollment binds Google signature, nonce, service account, project, zone and immutable VM ID", async () => {
  const zone = "us-central1-a";
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const calls: { url: string; body?: object }[] = [];
  const api = (async (url: string, body?: object) => {
    calls.push({ url, body });
    if (url.endsWith("/listManagedInstances")) return { managedInstances: [
      { instance: "zones/" + zone + "/instances/test-1", id: "9876543210123456789", instanceStatus: "RUNNING", currentAction: "NONE" },
    ] };
    if (url.endsWith("/instances/test-1")) return { id: "9876543210123456789", creationTimestamp: new Date().toISOString(), serviceAccounts: [{ email: workerAccount }] };
    return { targetSize: 1 };
  }) as GoogleRequest;
  const pool = new GcePool({ project, workerAccount, zone, group: "builders" }, origin, api, async () => publicKey);
  const token = (workerZone = zone, email = workerAccount) => new SignJWT({ email, email_verified: true,
    google: { compute_engine: { project_id: project, zone: workerZone, instance_id: "9876543210123456789" } } })
    .setProtectedHeader({ alg: "RS256" }).setIssuedAt().setIssuer("https://accounts.google.com")
    .setAudience(audience(origin, "123")).setExpirationTime("10m").sign(privateKey);
  const proof = await token();
  const identity = await pool.authenticate(proof, "123");
  assert.equal(identity?.vmId, (await pool.observe()).instances[0].vmId);
  assert.equal(await pool.authenticate(proof, "456"), undefined);
  assert.equal(await pool.authenticate(await token("us-central1-c"), "123"), undefined);
  assert.equal(await pool.authenticate(await token(zone, "other"), "123"), undefined);
  assert.equal(await pool.authenticate(proof + "abc", "123"), undefined);
  await pool.scale(2);
  assert.match(calls.at(-1)!.url, /resize\?size=2$/);
  await pool.remove(["test-1"]);
  assert.deepEqual(calls.at(-1)!.body, { instances: ["zones/us-central1-a/instances/test-1"] });
});
