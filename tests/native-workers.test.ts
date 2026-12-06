import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";
import { ROOT, checkedGit } from "../packages/common/fsutil.ts";
import { simulatorCount } from "../packages/environment-factory/apple-worker.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";

test("simulator inventory excludes booted, unavailable, duplicate and non-iOS devices", () => {
  const row = { udid: "ios", state: "Shutdown", isAvailable: true };
  const devices = { "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [row, row, { ...row, udid: "old", isAvailable: false }, { ...row, udid: "personal", state: "Booted" }],
    "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [{ ...row, udid: "watch" }] };
  assert.equal(simulatorCount(JSON.stringify({ devices })), 1);
  for (const invalid of ["", "{}", "not installed", '{"devices":null}']) assert.equal(simulatorCount(invalid), 0);
});

async function nativeBuild(t: TestContext, fixture: string, command: string, edit: { path: string; content: string }) {
  const studio = await createPlatform({ dataDir: DATA, desktopTargets: true });
  const token = "local_test_runner_token_for_native_worker";
  const actor = "local_test_operator_token_for_native_worker";
  const runnerId = "native-worker";
  const app = Fastify();
  installAccess(app, parseCredentials([{ id: runnerId, role: "runner", runnerId, token }, { id: "operator", role: "admin", token: actor }]));
  await registerRoutes(app, studio);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const child = spawn(process.execPath, ["--import", "tsx", "apps/runner-daemon/src/daemon.ts", "--api", address + "/api", "--id", runnerId,
    "--jobs", "--runtime", "native"], { cwd: ROOT, env: { ...process.env, DEVSTUDIO_TOKEN: token }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", d => { log += d; }); child.stderr.on("data", d => { log += d; });
  const exited = once(child, "exit");
  t.after(async () => { child.kill("SIGTERM"); await exited; await app.close(); studio.stopHeartbeat(); });
  await waitFor(() => studio.remoteJobs.available(runnerId) || child.exitCode !== null, 45_000);
  assert.ok(studio.remoteJobs.available(runnerId), log);
  const runner = studio.runnerInventory().find(r => r.runnerId === runnerId)!;
  if (fixture === "swift-app") {
    assert.equal(runner.platform.os, "darwin");
    assert.ok(runner.hardwareCapabilities.includes("simulator.ios"));
    assert.ok(runner.capacity.iosSimulators! > 0);
  }
  const source = join(DATA, "source with spaces");
  cpSync(join(ROOT, "fixtures", fixture), source, { recursive: true });
  writeFileSync(join(source, ".gitignore"), ".build/\nbin/\nobj/\n");
  await checkedGit(source, "init", "-q", "-b", "main");
  await checkedGit(source, "add", ".");
  await checkedGit(source, "-c", "user.name=test", "-c", "user.email=test@example.test", "commit", "-qm", "test");
  const repo = await studio.registerRepository(source);
  const task = await studio.createInitiative("Native verification", "Build the app", [repo.id], "feature", { test: command });
  const plan = await studio.planInitiative(task.id);
  const wp = plan.packages[0];
  wp.spec.execution.preferredHarness = "fixture";
  wp.spec.execution.maxAttempts = 1;
  wp.spec.execution.resources = { cpu: 1, memoryGB: 1 };
  wp.spec.execution.fixture = { edits: [edit] };
  const post = async (url: string, payload: object) => {
    const response = await app.inject({ method: "POST", url, payload, headers: { authorization: "Bearer " + actor } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  await post("/api/plans/" + plan.id + "/approve", { executionTarget: { runnerId, runtime: "native", platform: runner.platform } });
  const { executionId } = await post("/api/packages/" + wp.metadata.id + "/dispatch", { planId: plan.id, harness: "fixture" });
  const execution = studio.store.state.executions[executionId];
  await waitFor(() => ["Succeeded", "Failed", "Cancelled"].includes(execution.state), 210_000);
  assert.equal(execution.state, "Succeeded", execution.error ?? log);
  assert.equal(execution.placement?.runtime, "remote");
}

test("Studio approval and dispatch build Swift on a separately enrolled Mac", {
  skip: process.platform !== "darwin" || process.env.DEVSTUDIO_TEST_XCODE !== "1", timeout: 270_000,
}, async t => nativeBuild(t, "swift-app", 'test "$(cat .devstudio/runner-id)" = native-worker && swift build --disable-automatic-resolution',
  { path: "Sources/App/main.swift", content: 'print("hello")\n' }));
