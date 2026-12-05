import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { checkedGit, run } from "../packages/common/fsutil.ts";
import { workerPlatform } from "../packages/common/platform.ts";
import type { ExecutionEvidence } from "../packages/contracts/index.ts";

test("worker discovery only accepts supported OS and architecture pairs", () => {
  assert.deepEqual(workerPlatform("linux", "x86_64"), { os: "linux", architecture: "amd64" });
  assert.deepEqual(workerPlatform("linux", "aarch64"), { os: "linux", architecture: "arm64" });
  assert.equal(workerPlatform("linux", "armv7"), undefined);
  assert.equal(workerPlatform("unknown", "amd64"), undefined);
});

test("desktop approval, environment, verification and evidence agree on the worker", { timeout: 420_000 }, async t => {
  const dir = join(DATA, "source"); mkdirSync(dir);
  await checkedGit(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "seed.txt"), "seed");
  await checkedGit(dir, "add", ".");
  await checkedGit(dir, "-c", "user.name=fixture", "-c", "user.email=fixture@devstudio.local", "commit", "-qm", "baseline");
  const p = await createPlatform({ dataDir: DATA, desktopTargets: true });
  const app = Fastify(); await registerRoutes(app, p);
  try {
    const repo = await p.registerRepository(dir);
    const request = { repositoryId: repo.id, harness: "fixture" as const, network: "approved-registry", requireLive: true, runnerId: p.local.runnerId };
    const compile = (body: object) => app.inject({ method: "POST", url: "/api/environments/compile", payload: { ...request, ...body } }).then(r => r.json());
    const incompatible = await compile({ platform: { os: p.local.platform.os, architecture: p.local.platform.architecture === "amd64" ? "arm64" : "amd64" } });
    assert.equal(incompatible.status, "blocked");
    const required = await compile({ extra: [{ capability: "git.local", classification: "declared", source: { kind: "repository", ref: repo.id }, conditions: [{ os: "windows" }] }] });
    assert.match(required.blockedReasons.join(" "), /requires windows/);
    assert.match((await compile({ runnerId: "missing-runner" })).blockedReasons.join(" "), /missing-runner/);
    const rows = (await app.inject("/api/runners")).json().runners as typeof p.local[];
    for (const runner of rows.filter(r => r.poolId === "local" && r.status === "ready")) {
      const runtime = runner.runtimes[0];
      if (runtime === "docker" && process.env.DEVSTUDIO_TEST_DOCKER !== "1") continue;
      await t.test(runtime + " " + runner.platform.os + "/" + runner.platform.architecture, async () => {
        const init = await p.createInitiative("Exercise desktop target", "Add checked file", [repo.id], "feature", { test: "test -f done.txt" });
        const plan = await p.planInitiative(init.id);
        plan.packages[0].spec.execution.preferredHarness = "fixture";
        plan.packages[0].spec.execution.resources = { cpu: 1, memoryGB: 1, diskGB: 2 };
        plan.packages[0].spec.execution.fixture = { edits: [{ path: "done.txt", content: "verified" }], stepDelayMs: 5 };
        const approved = (await app.inject({ method: "POST", url: "/api/plans/" + plan.id + "/approve", payload: runtime === "native" ? {} : { executionTarget: { runnerId: runner.runnerId } } })).json();
        const target = { runnerId: runner.runnerId, platform: runner.platform, runtime };
        assert.deepEqual(approved.executionTarget, target);
        await assert.rejects(p.engine.dispatch(plan.id, "WP-01", { runnerId: "different" }), /approved target/);
        const ex = await p.engine.dispatch(plan.id, "WP-01", { harness: "fixture" });
        await waitFor(() => ["Succeeded", "Failed"].includes(ex.state), 300_000);
        assert.equal(ex.state, "Succeeded", ex.error);
        const evidence = p.artifacts.getJson<ExecutionEvidence>(ex.evidenceRef!)!;
        assert.deepEqual(evidence.executionTarget, target);
        assert.deepEqual(p.store.state.environments[ex.environmentId!].compiled.physicalPlan?.platform, target.platform);

        const cancelInit = await p.createInitiative("Cancel desktop execution", "Check runtime cleanup", [repo.id], "feature", { test: "test -f done.txt" });
        const cancelPlan = await p.planInitiative(cancelInit.id);
        cancelPlan.packages[0].spec.execution.preferredHarness = "fixture";
        cancelPlan.packages[0].spec.execution.resources = { cpu: 1, memoryGB: 1, diskGB: 2 };
        cancelPlan.packages[0].spec.execution.fixture = { hangSeconds: 30, stepDelayMs: 5 };
        p.approvePlan(cancelPlan.id, "tester", target);
        const cancelled = await p.engine.dispatch(cancelPlan.id, "WP-01", { harness: "fixture" });
        await waitFor(() => ["Running", "Failed"].includes(cancelled.state));
        assert.equal(cancelled.state, "Running", cancelled.error);
        await p.engine.cancel(cancelled.executionId);
        const env = p.store.state.environments[cancelled.environmentId!];
        await waitFor(() => cancelled.state === "Cancelled" && env.state === "Released");
        assert.equal(p.store.state.leases[cancelled.leaseId!].status, "released");
        if (runtime === "docker") {
          assert.notEqual((await run("docker", ["container", "inspect", env.runtimeId!])).code, 0);
          assert.notEqual((await run("docker", ["network", "inspect", "devstudio-" + env.runtimeId])).code, 0);
        }
      });
    }
    if (process.env.DEVSTUDIO_TEST_DOCKER === "1") {
      const docker = rows.find(r => r.poolId === "local" && r.runtimes.includes("docker"));
      assert.ok(docker, "Docker acceptance requires a live Linux engine");
      const previous = process.env.DOCKER_HOST;
      try {
        process.env.DOCKER_HOST = "unix://" + join(DATA, "missing.sock");
        const unavailable = await compile({ runnerId: docker.runnerId });
        assert.equal(unavailable.status, "blocked");
        assert.match(unavailable.blockedReasons.join(" "), /offline/);
      } finally {
        if (previous === undefined) delete process.env.DOCKER_HOST; else process.env.DOCKER_HOST = previous;
        await p.refreshDocker();
      }
      assert.equal(p.runnerInventory().find(r => r.runnerId === docker.runnerId)?.status, "ready");
    }
  } finally { p.stopHeartbeat(); await app.close(); }
});
