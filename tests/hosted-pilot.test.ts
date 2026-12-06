import { DATA, waitFor } from "./helpers.ts";
import { existsSync, renameSync, appendFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { startController } from "../apps/control-plane/src/controller.ts";
import { checkedGit, ROOT, run } from "../packages/common/fsutil.ts";
import { ALICE, connectedStudio } from "./github-fixture.ts";

const token = () => randomBytes(32).toString("hex");

test("a hosted controller starts without local binaries and serves authenticated CLI requests", async t => {
  const auth = join(DATA, "identities.json"), credential = token();
  writeFileSync(auth, JSON.stringify([{ id: "viewer", role: "viewer", token: credential }]));
  const env = { DEVSTUDIO_AUTH_FILE: auth, DEVSTUDIO_PUBLIC_ORIGIN: "https://studio.test", PATH: join(DATA, "empty") };
  const previous = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => { process.env = previous; });
  const session = await startController({ host: "127.0.0.1", port: 0, dataDir: join(DATA, "controller"), hosted: true });
  t.after(() => session.shutdown?.());
  assert.equal(session.ready.access, "authenticated");
  assert.equal(session.ready.capabilities.native, false);
  assert.equal(session.ready.capabilities.docker, false);
  assert.deepEqual(session.ready.capabilities.harnesses, []);
  assert.equal((await fetch(session.api + "/overview")).status, 401);
  const result = await run(process.execPath, ["--import", "tsx", "apps/control-plane/src/cli.ts", "overview", "--json"],
    { cwd: ROOT, env: { ...previous, DEVSTUDIO_API: session.api, DEVSTUDIO_TOKEN: credential } });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).edition, "hosted");
});

test("hosted startup requires HTTPS access, removes local execution and enforces placement even for admins", async t => {
  await assert.rejects(startController({ host: "127.0.0.1", dataDir: DATA, hosted: true, port: 0 }), /requires/);
  const { p, connection } = await connectedStudio(join(DATA, "hosted"), { hosted: true });
  t.after(() => p.stopHeartbeat());
  assert.deepEqual(Object.keys(p.runtimes), ["remote"]);
  assert.deepEqual(p.runnerInventory(), []);
  const app = Fastify();
  t.after(() => app.close());
  const admin = token(), runner = token();
  installAccess(app, parseCredentials([{ id: "admin", role: "admin", token: admin }, { id: "worker", role: "runner", runnerId: "worker", token: runner }]));
  await registerRoutes(app, p);
  const headers = { authorization: "Bearer " + admin };
  const overview = (await app.inject({ url: "/api/overview", headers })).json();
  assert.equal(overview.edition, "hosted");
  assert.deepEqual(overview.harnesses, {});
  assert.equal(overview.docker.available, false);
  for (const url of ["/api/repositories/register", "/api/demo/bootstrap", "/api/demo/preview", "/api/local-folders/browse"]) {
    assert.equal((await app.inject({ url, method: "POST", headers, payload: { path: DATA } })).statusCode, 403, url);
  }
  const payload = { ...p.local, runnerId: "worker", poolId: "daemon", jobTransport: "pull-v1", platform: { os: "linux", architecture: "amd64" } };
  const register = (credential: string, runtimes: string[]) => app.inject({ url: "/api/runners/register", method: "POST",
    headers: { authorization: "Bearer " + credential }, payload: { ...payload, runtimes } });
  assert.equal((await register(admin, ["docker"])).statusCode, 403);
  assert.equal((await register(runner, ["native"])).statusCode, 403);
  assert.equal((await register(runner, ["docker"])).statusCode, 200);
  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  const task = await p.createInitiative("Hosted", "Run on worker", [binding.repositoryId], "feature", { test: "exit 0" });
  const plan = await p.planInitiative(task.id);
  assert.throws(() => p.approvePlan(plan.id), /No eligible execution target/);
  await assert.rejects(p.analyzeRepository(binding.repositoryId), /local analysis/);
  await assert.rejects(p.selectGitHub("personal"), /local controller/);
  const local = await p.registerRepository(DATA);
  await assert.rejects(p.createInitiative("Forbidden", "Local", [local.id]), /bound/);
});

test("hosted App import, approval, Docker worker execution and re-verification deliver a single draft", {
  skip: process.env.DEVSTUDIO_TEST_DOCKER !== "1", timeout: 420_000,
}, async t => {
  const { p, fx, connection } = await connectedStudio(join(DATA, "docker"), { hosted: true });
  const app = Fastify();
  const worker = token(), runnerId = "pilot";
  installAccess(app, parseCredentials([{ id: "pilot", role: "runner", runnerId, token: worker }]));
  await registerRoutes(app, p);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const child = spawn(process.execPath, ["--import", "tsx", "apps/runner-daemon/src/daemon.ts", "--id", runnerId,
    "--api", address + "/api", "--jobs", "--runtime", "docker"], {
    cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, DEVSTUDIO_TOKEN: worker }, stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let log = "";
  child.stdout.on("data", data => log += data);
  child.stderr.on("data", data => log += data);
  t.after(async () => { child.kill("SIGTERM"); await exited; await app.close(); p.stopHeartbeat(); });
  await waitFor(() => p.remoteJobs.available(runnerId) || child.exitCode !== null, 30_000);
  assert.ok(p.remoteJobs.available(runnerId), log);
  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  const task = await p.createInitiative("Hosted", "Create a note", [binding.repositoryId], "feature", { test: "test -f done.txt" });
  const plan = await p.planInitiative(task.id);
  const wp = plan.packages[0];
  wp.spec.execution.preferredHarness = "fixture";
  wp.spec.execution.maxAttempts = 1;
  wp.spec.execution.resources = { cpu: 1, memoryGB: 1 };
  wp.spec.execution.fixture = { edits: [{ path: "done.txt", content: "verified" }] };
  p.approvePlan(plan.id);
  assert.equal(plan.executionTarget?.runnerId, runnerId);
  const execution = await p.engine.dispatch(plan.id, wp.metadata.id);
  await waitFor(() => ["Succeeded", "Failed", "Cancelled"].includes(execution.state), 360_000);
  assert.equal(execution.state, "Succeeded", execution.error);
  assert.equal(execution.placement?.runtime, "remote");
  const batch = p.integration.enqueue(task.id, [execution.changeSetId!]);
  await p.integration.process(batch.id, "pull-request");
  await p.integration.process(batch.id, "pull-request");
  assert.equal(fx.pulls.length, 1);
  assert.equal(fx.pulls[0].draft, true);
  assert.equal(batch.state, "published");
  for (const credential of [fx.key.pem, ...fx.issued]) assert.equal(log.includes(credential), false);
});

test("offline hosted backup restores Git refs, the ledger, evidence and encrypted GitHub App credentials", async () => {
  const root = join(DATA, "recovery");
  const { p, connection, keyFile, open } = await connectedStudio(root, { hosted: true });
  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  const path = p.store.state.repositories[binding.repositoryId].path;
  const head = await checkedGit(path, "rev-parse", "HEAD");
  const evidence = p.artifacts.put("backup test");
  const count = p.ledger.size;
  p.stopHeartbeat();
  const snapshot = join(root, "backup");
  const copy = (action: string) => run(process.execPath, ["--import", "tsx", "scripts/hosted-backup.ts", action, snapshot],
    { cwd: ROOT, env: { ...process.env, DEVSTUDIO_DATA: p.dataDir, DEVSTUDIO_SECRETS_KEY_FILE: keyFile, DEVSTUDIO_POSTGRES_FILE: undefined } });
  const backup = await copy("backup");
  assert.equal(backup.code, 0, backup.stderr);
  assert.notEqual((await copy("restore")).code, 0);
  renameSync(p.dataDir, join(root, "old"));
  const restore = await copy("restore");
  assert.equal(restore.code, 0, restore.stderr);
  const recovered = await open();
  try {
    assert.equal(recovered.ledger.size, count);
    assert.equal(recovered.artifacts.get(evidence.uri)?.toString(), "backup test");
    assert.equal(await checkedGit(path, "rev-parse", "HEAD"), head);
    await recovered.github.verifyInstallation(connection.id, 77);
  } finally { recovered.stopHeartbeat(); }
  renameSync(p.dataDir, join(root, "verified"));
  appendFileSync(join(snapshot, "data", "operational.json"), "damaged");
  assert.notEqual((await copy("restore")).code, 0);
  assert.ok(!existsSync(p.dataDir));
});
