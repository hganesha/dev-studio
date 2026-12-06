/** Cancel one packaged job, interrupt a separate job after its first edit, then resume it on the next launch. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Repository } from "../packages/contracts/index.ts";

const [studio, node, profile, phase] = process.argv.slice(2);
assert.ok(studio && node && profile && ["cancel", "resume"].includes(phase));
const { receipt } = JSON.parse(readFileSync(join(profile, ".controller-ready.json"), "utf8"));
assert.equal(receipt.api, new URL(receipt.origin).origin + "/api");
assert.equal(new URL(receipt.api).hostname, "127.0.0.1");
assert.equal(receipt.ready.access, "loopback");
const cli = (...args: string[]) => JSON.parse(execFileSync(node, ["--import", "tsx", "apps/control-plane/src/cli.ts", ...args, "--json"], {
  cwd: studio, encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, DEVSTUDIO_API: receipt.api },
}));
const repo = cli("repos").find((r: Repository) => r.name === "node-service");
const dirty = () => ["README.md", "scratch.txt"].map(name => readFileSync(join(repo.path, name), "base64"));
const marker = join(profile, "qa-cancelled.json");
async function until(id: string, state: string) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const reply = await fetch(receipt.api + "/executions/" + id, { signal: AbortSignal.timeout(10_000) });
    assert.ok(reply.ok);
    const detail = await reply.json();
    const current = detail.execution.state;
    if (current === state) return detail;
    assert.ok(!["Succeeded", "Failed", "Interrupted", "Cancelled"].includes(current), "Unexpected execution state " + current);
    await delay(100);
  }
  throw Error("Timed out waiting for " + state);
}
if (phase === "cancel") {
  const before = dirty();
  const task = cli("initiative", "Check cancellation and recovery", "--repos", repo.id, "--workflow", "demo");
  const plan = cli("plan", task.id);
  cli("approve", plan.id, "--runtime", "native", "--harness", "fixture");
  const { executionId } = cli("dispatch", "WP-01", "--plan", plan.id, "--harness", "fixture");
  await until(executionId, "Running");
  cli("cancel", executionId);
  const result = await until(executionId, "Cancelled");
  assert.ok(result.checkpoint?.checkpointId);
  assert.equal(result.environment.state, "Released");
  assert.deepEqual(dirty(), before);
  // A cancelled package stays terminal. Interrupt a separate attempt with a real edit on disk.
  const restart = cli("initiative", "Recover an interrupted helper", "--repos", repo.id, "--workflow", "demo");
  const fresh = cli("plan", restart.id);
  cli("approve", fresh.id, "--runtime", "native", "--harness", "fixture");
  const pending = cli("dispatch", "WP-01", "--plan", fresh.id, "--harness", "fixture");
  const running = await until(pending.executionId, "Running");
  const edit = join(profile, "workspaces", running.execution.workspaceId, "src", "farewell.js");
  const deadline = Date.now() + 20_000;
  while (!existsSync(edit) && Date.now() < deadline) await delay(25);
  assert.ok(existsSync(edit), "fixture did not produce a recoverable edit");
  writeFileSync(marker, JSON.stringify({ executionId: pending.executionId, cancelled: executionId, before,
    instance: receipt.ready.instanceId }), { mode: 0o600, flag: "wx" });
} else {
  const prior = JSON.parse(readFileSync(marker, "utf8"));
  assert.notEqual(receipt.ready.instanceId, prior.instance);
  const old = cli("execution", prior.executionId);
  assert.equal(cli("execution", prior.cancelled).execution.state, "Cancelled");
  assert.equal(old.execution.state, "Interrupted");
  assert.ok(old.checkpoint?.diffBytes > 0);
  assert.equal(old.lease.status, "superseded");
  const next = cli("resume", prior.executionId, "--harness", "fixture");
  const result = await until(next.executionId, "Succeeded");
  assert.equal(result.execution.attempt, old.execution.attempt + 1);
  assert.equal(result.execution.planId, old.execution.planId);
  assert.ok(result.evidence);
  assert.deepEqual(dirty(), prior.before);
  console.log("Bundled CLI cancellation, release, launcher restart and verified checkpoint resume passed");
}
