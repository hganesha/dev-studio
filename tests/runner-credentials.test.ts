import { HarnessPlanProposer } from "../packages/planning-engine/plan-proposer.ts";
import { checkedGit } from "../packages/common/fsutil.ts";
import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { RunnerWorker } from "../apps/runner-daemon/src/worker.ts";
import { RunnerJobs, RUNNER_JOB_VERSION } from "../packages/runner-transport/jobs.ts";
import { bindCredential, credentialSources, createHarnessHome, harnessLaunchEnv, harnessRedactor, releaseHarnessCredentials } from "../adapters/harness-common/credentials.ts";
import type { Initiative, RuntimeHandle } from "../packages/contracts/index.ts";

const base = "/api/runner-credentials";
const secret = "synthetic-provider-secret-12345";
const keyFile = join(DATA, "test-key");
const mockProvider = async (_url: unknown, options?: RequestInit) => {
  const headers = new Headers(options?.headers);
  return Response.json({ data: [{ id: "mock-model" }] }, { status: headers.get("authorization") === "Bearer " + secret ? 200 : 401 });
};

test("a tested key is opt-in, isolated per attempt, survives restart by reference and fails closed after revocation", async t => {
  const dir = join(DATA, "local");
  const opts = { dataDir: dir, secretsKeyFile: keyFile, modelFetcher: mockProvider };
  const studio = await createPlatform(opts);
  t.after(() => studio.stopHeartbeat());
  const app = Fastify();
  await registerRoutes(app, studio);
  t.after(() => app.close());
  const target = { runnerId: studio.local.runnerId, agent: "codex" };
  const key = studio.models.create({ name: "Local OpenAI", provider: "openai", key: secret }, "admin");
  const source = "connection:" + key.id;
  const put = (ref: string, revision: number) => app.inject({ method: "PUT", url: base, payload: { ...target, revision, source: ref } });
  for (const ref of ["env:PATH", "env:ANTHROPIC_API_KEY", "login:../../etc", "login:keychain", secret, "connection:wrong"]) {
    assert.equal((await put(ref, 0)).statusCode, 400);
  }
  const fake = join(DATA, "bin");
  mkdirSync(fake);
  writeFileSync(join(fake, "codex"), "#!/bin/sh\necho 'codex 0.172.0'\n", { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = fake + ":" + oldPath;
  t.after(() => { process.env.PATH = oldPath; });
  // Fake a completed login, then an expired one, without reading or mutating the desktop user's login.
  if (!process.env.WSL_DISTRO_NAME && !/microsoft/i.test((await import("node:os")).release())) {
    const oldHome = process.env.HOME;
    const home = join(DATA, "test-login");
    mkdirSync(join(home, ".codex"), { recursive: true });
    try {
      process.env.HOME = home;
      const login = () => app.inject({ method: "POST", url: base + "/test", payload: { ...target, source: "login" } });
      assert.equal((await login()).json().ok, false);
      const file = join(home, ".codex", "auth.json");
      writeFileSync(file, JSON.stringify({ tokens: { access_token: secret } }));
      const ready = await login();
      assert.equal(ready.json().ok, true);
      assert.ok(!ready.body.includes(secret));
      const expired = "header." + Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url") + ".signature";
      writeFileSync(file, JSON.stringify({ tokens: { access_token: expired } }));
      assert.match((await login()).json().detail, /expired/);
    } finally { if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome; }
  }
  const testResult = await app.inject({ method: "POST", url: base + "/test", payload: { ...target, source } });
  assert.equal(testResult.json().ok, true, testResult.body);
  assert.equal(studio.credentials.localChoice("codex"), undefined, "testing has no effect on dispatch");
  const saved = await put(source, 0);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal((await put("auto", 0)).statusCode, 409);
  assert.equal((await app.inject({ method: "POST", url: base + "/sign-in", payload: target })).statusCode, 403);
  const inventory = await app.inject({ method: "GET", url: base });
  assert.equal(inventory.json().runners[0].sources.codex, source);
  studio.stopHeartbeat();
  const restarted = await createPlatform(opts);
  t.after(() => restarted.stopHeartbeat());
  const runtime = { runtime: "native" } as RuntimeHandle;
  createHarnessHome(runtime);
  t.after(() => releaseHarnessCredentials(runtime));
  const task = {} as Initiative;
  assert.throws(() => restarted.credentials.prepare(runtime, target.runnerId, "codex", task, "other"), /different model connections/);
  assert.equal(restarted.credentials.prepare(runtime, target.runnerId, "codex", task, key.id), source);
  assert.equal(bindCredential(runtime, credentialSources("codex")).ok, true);
  const home = harnessLaunchEnv(runtime).HOME;
  assert.equal(JSON.parse(readFileSync(join(home, ".codex/auth.json"), "utf8")).OPENAI_API_KEY, secret);
  assert.ok(!harnessRedactor(runtime)(secret).includes(secret));
  assert.ok(!JSON.stringify([runtime, restarted.store.state, restarted.ledger.query({}), inventory.body, testResult.body, saved.body]).includes(secret));
  restarted.models.revoke(key.id, { revision: key.revision }, "admin");
  assert.throws(() => restarted.credentials.localChoice("codex", task), /revoked/);
  const runner = restarted.credentials.list(false)[0];
  restarted.credentials.save(runner, "codex", "auto", runner.revision, "admin");
  assert.equal(restarted.credentials.localChoice("codex"), undefined);
});

test("remote credential checks use the worker and only a reference, isolated from the controller and incompatible daemons", async t => {
  const studio = await createPlatform({ dataDir: join(DATA, "remote"), secretsKeyFile: keyFile });
  t.after(() => studio.stopHeartbeat());
  const workerId = "worker-test";
  studio.store.mutate(s => { s.runners[workerId] = { ...studio.local, runnerId: workerId, poolId: "daemon", jobTransport: "pull-v1", runtimes: ["docker"] }; });
  const jobs = studio.remoteJobs;
  const { epoch } = jobs.claim(workerId, undefined, RUNNER_JOB_VERSION);
  const remote = studio.credentials.list(true).find(r => r.id === workerId)!;
  assert.equal(remote.canSignIn, false);
  for (const source of ["connection:mc-foo", "login", "env:PATH", "env:OPENROUTER_API_KEY"]) {
    assert.throws(() => studio.credentials.save(remote, "claude", source, 0, "admin"));
  }
  const source = "env:ANTHROPIC_API_KEY";
  studio.credentials.save(remote, "claude", source, 0, "admin");
  assert.equal(studio.credentials.localChoice("claude"), undefined);
  const ref = studio.credentials.prepare({ runtime: "remote", executionRuntime: "docker" } as RuntimeHandle, workerId, "claude", {} as Initiative);
  assert.equal(ref, source);
  const worker = new RunnerWorker(workerId, "docker");
  t.after(() => worker.close());
  const old = process.env.ANTHROPIC_API_KEY;
  t.after(() => { if (old === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = old; });
  for (const available of [true, false]) {
    if (available) process.env.ANTHROPIC_API_KEY = secret; else delete process.env.ANTHROPIC_API_KEY;
    const pending = studio.credentials.test(remote, "claude", source, "admin");
    const job = jobs.claim(workerId, epoch, RUNNER_JOB_VERSION).job!;
    assert.deepEqual(job.input, { agent: "claude", source });
    const value = await worker.execute(job);
    assert.deepEqual(value, { ok: available });
    jobs.complete(workerId, job.id, epoch, { ok: true, value });
    assert.equal((await pending).ok, available);
  }
  const legacy = new RunnerJobs();
  legacy.claim(workerId, undefined, 3);
  assert.equal(legacy.supportsStudioTools(workerId), true);
  const pending = legacy.call(workerId, "RJOB-1", "preflight", { harness: "claude", credentialSource: source });
  assert.equal(legacy.claim(workerId, legacy.epoch, 3).job, null);
  await assert.rejects(pending, /upgrade the runner/);
});

test("shared Studio restricts credential management to admins and cannot start desktop logins", async t => {
  const studio = await createPlatform({ dataDir: join(DATA, "shared"), secretsKeyFile: keyFile });
  const app = Fastify();
  t.after(() => studio.stopHeartbeat());
  const identities = ["admin", "operator", "viewer", "approver"].map(role => ({ id: role, role, token: role.repeat(10) }));
  installAccess(app, parseCredentials(identities));
  await registerRoutes(app, studio);
  t.after(() => app.close());
  const payload = { runnerId: studio.local.runnerId, agent: "pi", revision: 0, source: "login:anthropic" };
  for (const { role, token } of identities) {
    const headers = { authorization: "Bearer " + token };
    const expected = role === "admin" ? 200 : 403;
    assert.equal((await app.inject({ method: "GET", url: base, headers })).statusCode, expected);
    assert.equal((await app.inject({ method: "PUT", url: base, headers, payload })).statusCode, expected);
    assert.equal((await app.inject({ method: "POST", url: base + "/sign-in", headers, payload })).statusCode, 403);
    if (role !== "admin") assert.equal((await app.inject({ method: "POST", url: base + "/test", headers, payload })).statusCode, 403);
  }
});

test("a native run uses its selected provider key and keeps it out of checks and the original checkout", { timeout: 120_000 }, async t => {
  const bin = join(DATA, "fake-runner-bin"), source = join(DATA, "repository");
  mkdirSync(bin); mkdirSync(source);
  const env = { PATH: bin + ":" + process.env.PATH, DEVSTUDIO_PLANNER_HARNESS: "off",
    DEVSTUDIO_PI_CREDENTIAL: "env:OPENAI_API_KEY", OPENAI_API_KEY: "unselected-host-key" };
  const old = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  t.after(() => { for (const [name, value] of Object.entries(old)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  Object.assign(process.env, env);
  writeFileSync(join(bin, "pi"), [
    "#!/bin/sh", 'if [ "$1" = "--version" ]; then echo 0.82.1; exit 0; fi',
    'test "$OPENAI_API_KEY" = "' + secret + '" || exit 2', 'echo accepted > result.txt',
    'echo \'{"type":"tool_execution_start","toolName":"edit"}\'',
  ].join("\n") + "\n", { mode: 0o700 });
  await checkedGit(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "result.txt"), "before\n");
  await checkedGit(source, "add", "-A");
  await checkedGit(source, "-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "baseline");
  const studio = await createPlatform({ dataDir: join(DATA, "native-dispatch"), secretsKeyFile: keyFile });
  t.after(() => studio.stopHeartbeat());
  const key = studio.models.create({ name: "Default", provider: "openai", key: secret }, "admin");
  const runner = studio.credentials.list(false)[0];
  studio.credentials.save(runner, "pi", "connection:" + key.id, 0, "admin");
  const repo = await studio.registerRepository(source);
  const task = await studio.createInitiative("Edit result", "Update result.txt", [repo.id], "feature", {
    test: 'test -z "$OPENAI_API_KEY" && grep -q accepted result.txt',
  });
  // Exercise the separate installed-agent planning path with a CLI that echoes a credential.
  writeFileSync(join(bin, "codex"), [
    "#!/bin/sh", 'test -z "$OPENAI_API_KEY" || exit 2', 'grep -q "' + secret + '" "$CODEX_HOME/auth.json" || exit 3',
    'echo \'{"item":{"type":"agent_message","text":"planned ' + secret + '"}}\'',
  ].join("\n") + "\n", { mode: 0o700 });
  studio.credentials.save(runner, "codex", "connection:" + key.id, 1, "admin");
  const snapshot = await studio.snapshotRepository(repo.id);
  const input = { repository: repo, profile: snapshot.profile ?? await studio.inspectRepository(repo.id), snapshot, paths: ["result.txt"], checkoutPath: source };
  process.env.DEVSTUDIO_PLANNER_HARNESS = "codex";
  const proposal = await new HarnessPlanProposer(studio.credentials.localChoice).propose({
    ...input, repositories: [input], initiative: task, harnesses: ["codex"], prompt: "Plan the edit", timeoutMs: 15_000,
  });
  assert.match(String(proposal.raw), /^planned /);
  assert.ok(!String(proposal.raw).includes(secret));
  process.env.DEVSTUDIO_PLANNER_HARNESS = "off";
  const plan = await studio.planInitiative(task.id);
  studio.approvePlan(plan.id);
  const attempt = await studio.engine.dispatch(plan.id, plan.packages[0].metadata.id, { harness: "pi", runnerId: runner.id, network: "approved-registry" });
  await waitFor(() => ["Failed", "Succeeded", "Cancelled"].includes(attempt.state), 90_000);
  assert.equal(attempt.state, "Succeeded", attempt.error);
  assert.equal(process.env.OPENAI_API_KEY, "unselected-host-key");
  assert.equal(readFileSync(join(source, "result.txt"), "utf8"), "before\n");
  assert.ok(!JSON.stringify([studio.store.state, studio.ledger.query({})]).includes(secret));
});
