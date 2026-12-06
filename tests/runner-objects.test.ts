import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";
import { runnerApi, readRunnerToken } from "../apps/runner-daemon/src/enrollment.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { WorkspaceObjects } from "../packages/artifact-store/workspace-objects.ts";
import { MAX_BUNDLE_BYTES, MAX_PATCH_BYTES, RUNNER_JOB_VERSION, RunnerJobs } from "../packages/runner-transport/jobs.ts";
import { CHUNK_BYTES, workerObjects } from "../packages/runner-transport/objects.ts";
import { exportWorkspace } from "../packages/runner-transport/workspace.ts";
import { ROOT, checkedGit, run } from "../packages/common/fsutil.ts";
import { runtimeCommand } from "../packages/verification-engine/runtime.ts";
import type { PhysicalRuntimePlan } from "../packages/contracts/index.ts";
import type { PullRuntimeAdapter } from "../adapters/runtime-remote/transport.ts";

test("worker enrollment enforces HTTPS, pool binding and private file rotation", () => {
  assert.throws(() => runnerApi("http://external.example/api", true), /HTTPS/);
  assert.throws(() => runnerApi("https://user@external.example/api", true), /credentials/);
  assert.equal(runnerApi("https://example.test/api/", true), "https://example.test/api");
  const path = join(DATA, "token");
  const first = randomBytes(32).toString("hex"), second = randomBytes(32).toString("hex");
  writeFileSync(path, first, { mode: 0o600 });
  assert.equal(readRunnerToken(path), first);
  writeFileSync(path + ".next", second, { mode: 0o600 });
  renameSync(path + ".next", path);
  assert.equal(readRunnerToken(path), second);
  if (process.platform !== "win32") {
    chmodSync(path, 0o644);
    assert.throws(() => readRunnerToken(path), /private/);
  }
  assert.throws(() => parseCredentials([{ id: "x", token: first, role: "runner", runnerId: "x", poolId: "local" }]), /pool assignment/);
});

test("workspace objects refuse foreign, expired, corrupted and incomplete reads, then reap expired bytes", () => {
  let now = 10;
  const objects = new WorkspaceObjects(join(DATA, "expiry"), () => now);
  const ref = objects.put("alpha", "backup", Buffer.from("backup"), 20);
  const good = objects.put("beta", "artifact", Buffer.from("backup"), 30);
  assert.throws(() => objects.get("beta", ref), /foreign/);
  assert.throws(() => objects.get("alpha", { ...ref, size: 1 }), /mismatch/);
  assert.throws(() => objects.get("../a", { ...ref, workspace: "../a" }), /foreign/);
  writeFileSync(join(objects.root, "alpha", "backup", ref.expiresAt + "." + ref.sha256), "tamper");
  assert.throws(() => objects.get("alpha", ref), /mismatch/);
  now = 20;
  assert.throws(() => objects.get("alpha", ref), /expired/);
  assert.equal(objects.sweep(), 1);
  assert.equal(objects.get("beta", good).toString(), "backup");
  assert.equal(objects.sweep(), 0);
});

test("object channels reject foreign claims, stale epochs, tampering and substitution, and survive a lost reply", async () => {
  const jobs = new RunnerJobs(new WorkspaceObjects(join(DATA, "uploads")), () => ({ studioWorkspaceId: "alpha", projectId: "alpha-p" }));
  const runner = "west", runtime = "RJOB-123", grants = { workspaces: ["alpha"], projects: ["alpha-p"] };
  const { epoch } = jobs.claim(runner, undefined, RUNNER_JOB_VERSION);
  jobs.bind(runtime, "exec");
  const denied = jobs.call(runner, runtime, "collect", null);
  assert.equal(jobs.claim(runner, epoch, RUNNER_JOB_VERSION, { ...grants, projects: ["beta-p"] }).job, null);
  await assert.rejects(denied, /workspace and project/);
  const pending = jobs.call(runner, runtime, "collect", null);
  const job = jobs.claim(runner, epoch, RUNNER_JOB_VERSION, grants).job!;
  const read = { op: "read", slot: "bundle", offset: 0 } as const;
  assert.throws(() => jobs.transfer("east", job.id, epoch, read, grants), /unassigned/);
  assert.throws(() => jobs.transfer(runner, job.id, "stale", read, grants), /unassigned/);
  assert.throws(() => jobs.transfer(runner, job.id, epoch, read, {}), /unassigned/);
  assert.throws(() => jobs.transfer(runner, job.id, epoch, read, grants), /invalid patch/);
  let lost = false;
  const client = workerObjects(runner, job.id, { epoch, post: async (_path, body) => {
    const answer = jobs.transfer(runner, job.id, epoch, body as any, grants);
    if (!lost) { lost = true; throw new Error("lost reply"); }
    return answer;
  } });
  const patch = Buffer.alloc(CHUNK_BYTES + 1, 0x42);
  const ref = await client.write(patch);
  assert.equal(ref.kind, "checkpoint");
  assert.equal(jobs.complete(runner, job.id, epoch, { ok: true, value: { patch: { ...ref, workspace: "beta" } } }, grants), true);
  await assert.rejects(pending, /unassigned runner patch/);
  assert.throws(() => jobs.transfer(runner, job.id, epoch, read, grants), /unassigned/);
  const source = jobs.objects!.put("alpha", "bundle", Buffer.from("valid"), Date.now() + 1000);
  const corrupt = workerObjects(runner, job.id, { epoch, post: async () => ({ data: Buffer.from("wrong").toString("base64") }) });
  await assert.rejects(corrupt.read("bundle", source), /digest mismatch/);
});

const docker = process.env.DEVSTUDIO_TEST_DOCKER === "1";
test("a separate daemon fetches a large Git history and returns an oversized patch and checkpoint by reference", { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(DATA, "transfer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runnerId = "large-runner", token = randomBytes(32).toString("hex"), tokenFile = join(dir, "worker.token");
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const cert = join(dir, "cert.pem"), key = join(dir, "key.pem");
  if (docker) {
    const result = await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"]);
    assert.equal(result.code, 0, result.stderr);
  }
  const api = Fastify({ forceCloseConnections: true, ...(docker && { https: { key: readFileSync(key), cert: readFileSync(cert) } }) });
  const studio = await createPlatform({ dataDir: dir });
  installAccess(api, parseCredentials([{ id: runnerId, role: "runner", runnerId, poolId: "private", token }]));
  await registerRoutes(api, studio);
  const base = await api.listen({ host: "127.0.0.1", port: 0 });
  const headers = { authorization: "Bearer " + token };
  assert.equal((await api.inject({ method: "POST", url: "/api/runners/register", headers, payload: { ...studio.local, runnerId, poolId: "other" } })).statusCode, 403);
  assert.equal((await api.inject({ method: "POST", url: "/api/github/connections", headers, payload: {} })).statusCode, 403);
  const runtime = docker ? "docker" : "native";
  const child = spawn(process.execPath, ["--import", "tsx", "apps/runner-daemon/src/daemon.ts", "--api", base + "/api",
    "--jobs", "--runtime", runtime, "--pool", "private", "--id", runnerId, "--token-file", tokenFile],
    { cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, DEVSTUDIO_CLOUD_STORE_FILE: "controller-only", ...(docker && { NODE_EXTRA_CA_CERTS: cert }) }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { output += data; });
  const exit = once(child, "exit");
  t.after(async () => {
    child.kill("SIGTERM");
    await exit;
    await api.close();
    studio.stopHeartbeat();
    assert.ok(!output.includes(token));
  });
  await waitFor(() => studio.remoteJobs.available(runnerId) || child.exitCode !== null, 25_000, 100);
  assert.ok(studio.remoteJobs.available(runnerId), output);
  const repo = join(dir, "source");
  mkdirSync(repo);
  await checkedGit(repo, "init", "-q");
  writeFileSync(join(repo, "payload"), randomBytes(MAX_BUNDLE_BYTES + 1024));
  await checkedGit(repo, "add", ".");
  await checkedGit(repo, "-c", "user.name=test", "-c", "user.email=qa@example.test", "commit", "-qm", "large object");
  const head = await checkedGit(repo, "rev-parse", "HEAD");
  await assert.rejects(exportWorkspace(repo), /exceeds 16 MiB/);
  const plan: PhysicalRuntimePlan = {
    id: "large-transfer", runtime, runnerId, poolId: "private", environmentDigest: "-", imageKey: "-", dependencyCacheKey: "-",
    cacheStatus: "not-applicable", reuseStrategy: "native-toolchain", artifacts: [], candidates: [], estimatedProvisioningSeconds: 0,
    resources: { cpu: 1, memoryGB: 1, diskGB: 1, profile: "standard-implementation" },
  };
  const adapter = studio.runtimes.remote as PullRuntimeAdapter;
  const imageId = docker ? execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", "node:22-bookworm-slim"],
    { encoding: "utf8" }).trim() : undefined;
  const handle = await adapter.provision(plan, repo, imageId ? { imageId } : undefined);
  try {
    await adapter.enforce(handle, { network: "restricted", allowPaths: [], denyPaths: [], privileged: false, cpu: 1, memoryGB: 1 });
    const isolated = await runtimeCommand(handle, 'node -e "if (process.env.DEVSTUDIO_CLOUD_STORE_FILE || process.env.DEVSTUDIO_TOKEN) process.exit(1)"');
    assert.equal(isolated.code, 0, "controller configuration or enrollment token leaked to the worker command");
    const result = await runtimeCommand(handle, 'node -e "require(\'fs\').writeFileSync(\'change.txt\', Buffer.alloc(9437184, 65))"');
    assert.equal(result.code, 0, result.stderr);
    const saved = await adapter.checkpoint(handle);
    assert.ok(saved.artifact.size > MAX_PATCH_BYTES);
    await adapter.sync(handle, head);
    assert.equal(readFileSync(join(repo, "change.txt")).length, 9437184);
    for (const kind of ["bundle", "patch", "checkpoint"]) {
      assert.ok(readdirSync(join(dir, "objects", "default", kind)).length);
    }
  } finally { await adapter.release(handle); }
});

test("a copied workspace archive restores reachable Git history and evidence into a fresh profile", async () => {
  const { cpSync } = await import("node:fs");
  const { ArtifactStore } = await import("../packages/artifact-store/cas.ts");
  const { archiveWorkspace, restoreWorkspace } = await import("../packages/artifact-store/backup.ts");
  const dir = mkdtempSync(join(DATA, "archive-"));
  try {
    const local = new WorkspaceObjects(dir);
    const cas = new ArtifactStore(dir);
    const evidence = cas.put("verified patch");
    const repo = join(dir, "repo");
    mkdirSync(repo);
    await checkedGit(repo, "init", "-q");
    for (const content of ["first", "second"]) {
      writeFileSync(join(repo, "notes"), content);
      await checkedGit(repo, "add", "notes");
      await checkedGit(repo, "-c", "user.name=test", "-c", "user.email=qa@example.test", "commit", "-qm", content);
    }
    const head = await checkedGit(repo, "rev-parse", "HEAD");
    const ref = await archiveWorkspace(local, "alpha", repo, cas, [evidence.uri], Date.now() + 3600000);
    const restored = new WorkspaceObjects(join(dir, "other"));
    cpSync(local.root, restored.root, { recursive: true });
    rmSync(repo, { recursive: true });
    const destination = join(dir, "recovery");
    await assert.rejects(restoreWorkspace(restored, "beta", ref, destination), /foreign/);
    assert.deepEqual(await restoreWorkspace(restored, "alpha", ref, destination), { head, artifacts: 1 });
    assert.equal(await checkedGit(join(destination, "repo"), "show", "HEAD^:notes"), "first");
    assert.equal(new ArtifactStore(destination).get(evidence.uri)?.toString(), "verified patch");
    await assert.rejects(restoreWorkspace(restored, "alpha", ref, destination), /EEXIST/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
