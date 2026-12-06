/** Run from the QA checkout against a disposable installed profile, including its own CLI and Node. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DeliveryRecord, ExecutionAttempt, Repository } from "../packages/contracts/index.ts";

const [studio, node, profile] = process.argv.slice(2);
if (!studio || !node || !profile) throw Error("Supply the packaged Studio root, bundled Node executable and fresh disposable profile directory.");
const { receipt } = JSON.parse(readFileSync(join(profile, ".controller-ready.json"), "utf8"));
const url = new URL(receipt.origin);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.protocol, "http:");
const api = url.origin + "/api";
const cli = (...args: string[]) => JSON.parse(execFileSync(node, ["--import", "tsx", "apps/control-plane/src/cli.ts", ...args, "--json"], {
  cwd: studio, encoding: "utf8", timeout: 60_000,
  env: { PATH: process.env.PATH, HOME: process.env.HOME, DEVSTUDIO_API: api },
}));
const get = async (path: string) => {
  const response = await fetch(api + path, { signal: AbortSignal.timeout(15_000) });
  assert.ok(response.ok, path + " failed with HTTP " + response.status);
  return response.json();
};
const ready = cli("startup");
assert.equal(ready.instanceId, receipt.ready.instanceId);
assert.equal(ready.access, "loopback");
assert.equal(cli("repos").length, 0, "Run on an empty, disposable package profile.");
const { chromium } = createRequire(import.meta.url)("playwright");
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  await page.goto(url.origin);
  await page.getByText("Developer", { exact: true }).click();
  await page.getByRole("button", { name: "Load conformance fixtures" }).click();
  await page.getByRole("checkbox", { name: /node-service/ }).check();
  const repo = cli("repos").find((r: Repository) => r.name === "node-service");
  const dirtyFiles = ["README.md", "scratch.txt"].map(name => join(repo.path, name));
  const before = dirtyFiles.map(file => readFileSync(file));
  await page.getByRole("textbox", { name: "What should change?" }).fill("Add farewell and emphasis helpers.");
  await page.getByText("Advanced options").click();
  await page.getByLabel("Kind of work").selectOption("demo");
  const planned = page.waitForResponse((r: { url(): string }) => /\/api\/initiatives\/[^/]+\/plan$/.test(r.url()));
  await page.getByRole("button", { name: "Make a plan" }).click();
  const plan = await (await planned).json();
  await page.getByRole("button", { name: "Approve and start" }).waitFor();
  const approved = cli("approve", plan.id, "--runtime", "native", "--harness", "fixture");
  const target = approved.executionTarget;
  assert.equal(target.runtime, "native");
  cli("run", plan.id);
  const deadline = Date.now() + 180_000;
  const answered = new Set<string>();
  let attempts: ExecutionAttempt[] = [];
  while (Date.now() < deadline) {
    const snapshot = await get("/plans/" + plan.id);
    attempts = snapshot.executions;
    if (["WP-01", "WP-02"].every(id => snapshot.states[id].state === "IntegrationQueued")) break;
    for (const ex of attempts.filter(ex => ex.state === "Running")) {
      const detail = await get("/executions/" + ex.executionId);
      for (const interaction of detail.interactions) {
        if (interaction.kind === "approval" && !answered.has(interaction.id)) {
          cli("tool-approval", ex.executionId, interaction.id, "approve");
          answered.add(interaction.id);
        }
      }
    }
    await delay(250);
  }
  const successes = attempts.filter(ex => ex.state === "Succeeded");
  assert.equal(successes.length, 2, "both first-layer fixture steps must verify");
  assert.ok(successes.some(ex => ex.workPackageId === "WP-02" && ex.attempt === 2), "checkpoint recovery");
  for (const ex of successes) {
    const detail = cli("execution", ex.executionId);
    assert.ok(detail.evidence);
    assert.equal(detail.environment.compiled.physicalPlan.runnerId, target.runnerId);
    assert.equal(detail.environment.compiled.physicalPlan.runtime, target.runtime);
  }
  const batch = cli("integrate", plan.initiativeId, "--plan", plan.id, "--strategy", "patch-bundle");
  let delivery: DeliveryRecord | undefined;
  for (let retry = 0; retry < 180 && !delivery; retry++) {
    delivery = (await get("/deliveries")).find((d: DeliveryRecord) => d.batchId === batch.id);
    if (!delivery) await delay(500);
  }
  assert.equal(delivery?.strategy, "patch-bundle");
  assert.ok(delivery?.artifact);
  const response = await fetch(api + "/artifacts/" + delivery.artifact.digest.slice(7));
  assert.ok(response.ok);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.ok(bytes.length > 0);
  assert.equal("sha256:" + createHash("sha256").update(bytes).digest("hex"), delivery.artifact.digest);
  assert.deepEqual(dirtyFiles.map(file => readFileSync(file)), before);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ backend: ready.backend, target, harness: "fixture", credential: "none",
    checkpointRecovery: true, verifiedSteps: successes.length, delivery: delivery.artifact.digest, dirtyFilesPreserved: true }));
} finally { await browser.close(); }
