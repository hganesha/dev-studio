import { packageKey } from "../packages/persistence/store.ts";
import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { createPlatform } from "../apps/control-plane/src/platform.ts";

/**
 * MVP acceptance (§54) on the node-service fixture: unfamiliar repo analysis, environment compilation,
 * parallel isolated execution, user-change preservation, crash → cross-attempt checkpoint recovery,
 * dynamic expansion, independent verification, controlled integration, delivery, controller-restart recovery.
 */
test("end-to-end: plan → parallel execution → recovery → integration → restart reconciliation", { timeout: 240_000 }, async () => {
  const p = await createPlatform({ dataDir: DATA });
  const repos = await p.bootstrapFixtures();
  const repo = repos.find((r) => r.name === "node-service")!;
  const profile = p.store.state.profiles[repo.id];
  assert.ok(profile.strategy.scenarios.includes("dirty"));

  const ini = await p.createInitiative("Greeting helpers", "Add helpers", [repo.id], "demo");
  const plan = await p.planInitiative(ini.id);
  assert.throws(() => p.engine.readiness(plan.id).forEach((r) => { if (!r.ready) throw new Error("not approved"); }));
  plan.packages.find(w => w.metadata.id === "WP-03")!.spec.execution.fixture!.hangSeconds = 60;
  p.approvePlan(plan.id);
  const st = (id: string) => p.store.state.packageStates[packageKey(plan.id, id)]?.state;
  await p.engine.dispatch(plan.id, "WP-01"); await p.engine.dispatch(plan.id, "WP-02");
  await assert.rejects(p.engine.dispatch(plan.id, "WP-03"), /must be integrated/);
  await waitFor(() => st("WP-01") === "IntegrationQueued" && st("WP-02") === "IntegrationQueued", 120_000);

  const wp2 = Object.values(p.store.state.executions).filter((e) => e.workPackageId === "WP-02").sort((a, b) => a.attempt - b.attempt);
  assert.equal(wp2.length, 2, "crash triggers a second attempt");
  assert.equal(wp2[0].state, "Failed"); assert.equal(wp2[1].state, "Succeeded");
  assert.equal(wp2[1].checkpointRef !== undefined, true);
  const env2 = p.store.state.environments[wp2[1].environmentId!];
  assert.ok(env2.revisions.length >= 2, "dynamic expansion produced a new environment revision");
  assert.equal(env2.state, "Released");
  const ev = p.artifacts.getJson<any>(wp2[1].evidenceRef!);
  assert.deepEqual(ev.changedFiles.sort(), ["src/shout.js", "test/shout.test.js"]);
  assert.equal(ev.acceptanceValidation.passed, true);

  // controlled integration + delivery
  const css = ["WP-01", "WP-02"].map((w) => Object.values(p.store.state.executions).find((e) => e.workPackageId === w && e.state === "Succeeded")!.changeSetId!);
  const batch = p.integration.enqueue(ini.id, css);
  assert.equal(p.integration.enqueue(ini.id, css).id, batch.id, "enqueue is idempotent");
  await p.integration.process(batch.id);
  assert.equal(p.store.state.batches[batch.id].state, "published");
  const d1 = Object.values(p.store.state.deliveries).length;
  await p.integration.process(batch.id);
  assert.equal(Object.values(p.store.state.deliveries).length, d1, "retry does not duplicate delivery");
  const branchFiles = execFileSync("git", ["-C", repo.path, "ls-tree", "-r", "--name-only", `devstudio/delivery/${ini.id.toLowerCase()}`]).toString();
  assert.match(branchFiles, /src\/farewell\.js/); assert.match(branchFiles, /src\/shout\.js/);
  const status = execFileSync("git", ["-C", repo.path, "status", "--porcelain"]).toString();
  assert.match(status, / M README\.md/); assert.match(status, /\?\? scratch\.txt/);
  assert.equal(execFileSync("git", ["-C", repo.path, "rev-parse", "--abbrev-ref", "HEAD"]).toString().trim(), "main");

  // controller restart while WP-03 is running
  const ex3 = await p.engine.dispatch(plan.id, "WP-03");
  await waitFor(() => p.store.state.executions[ex3.executionId].state === "Running", 15_000);
  assert.equal(ex3.sourceBaseline, batch.acceptedHead);
  assert.deepEqual(ex3.dependencyInputs?.map(input => input.commit), [batch.acceptedHead, batch.acceptedHead]);
  p.store.flush = () => {}; // the old controller "dies": it can no longer persist anything
  const p2 = await createPlatform({ dataDir: DATA });
  assert.ok(p2.reconciled.some((n) => n.includes(ex3.executionId)));
  assert.equal(p2.store.state.executions[ex3.executionId].state, "Interrupted");
  assert.equal(p2.store.state.packageStates[packageKey(plan.id, "WP-03")].state, "Interrupted");
  const resumed = await p2.engine.resume(ex3.executionId);
  await waitFor(() => ["Succeeded", "Failed"].includes(p2.store.state.executions[resumed.executionId].state), 90_000);
  assert.equal(p2.store.state.executions[resumed.executionId].state, "Succeeded");
  assert.equal(p2.store.state.packageStates[packageKey(plan.id, "WP-03")].state, "IntegrationQueued");
  assert.ok(p2.ledger.query({ type: "agent.execution.interrupted" }).length >= 1);

  // second integration batch on the same initiative extends the same integration branch and reviews only its own range
  const cs3 = p2.store.state.executions[resumed.executionId].changeSetId!;
  const b2 = p2.integration.enqueue(ini.id, [cs3]);
  await p2.integration.process(b2.id);
  const batch2 = p2.store.state.batches[b2.id];
  assert.equal(batch2.state, "published", JSON.stringify(batch2.steps));
  assert.ok(batch2.steps.find((s) => s.step === "review")!.ok);
  const files2 = execFileSync("git", ["-C", repo.path, "ls-tree", "-r", "--name-only", `devstudio/delivery/${ini.id.toLowerCase()}`]).toString();
  assert.match(files2, /docs\/API\.md/); assert.match(files2, /src\/shout\.js/);
  assert.equal(p2.store.state.packageStates[packageKey(plan.id, "WP-03")].state, "Delivered");
  void join;
});
