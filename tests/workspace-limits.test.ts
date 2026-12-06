import { DATA } from "./helpers.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createPlatform } from "../apps/control-plane/src/platform.ts";

test("workspace dispatch limits include reservations, isolate workspaces and allow draining", async t => {
  const file = join(DATA, "quotas.json");
  writeFileSync(file, JSON.stringify({ "*": 1, blocked: 0 }));
  const studio = await createPlatform({ dataDir: DATA, workspaceLimitsFile: file });
  t.after(() => studio.stopHeartbeat());
  const repos = await studio.bootstrapFixtures();
  const repo = repos.find(r => r.name === "node-service")!;
  const blocked = studio.scope.createWorkspace({ id: "blocked", name: "Blocked" }, "admin");
  const project = studio.scope.createProject({ name: "Drained", studioWorkspaceId: blocked.id, repositoryIds: [repo.id] }, "admin");
  const planFor = async (projectId?: string) => {
    const initiative = await studio.createInitiative("quota check", "check", [repo.id], "demo", undefined, undefined,
      undefined, undefined, undefined, projectId);
    const plan = await studio.planInitiative(initiative.id);
    studio.approvePlan(plan.id);
    return plan;
  };
  const drained = await planFor(project.id);
  await assert.rejects(studio.engine.dispatch(drained.id, "WP-01"), /limit \(0\)/);
  const plan = await planFor();
  const attempt = await studio.engine.dispatch(plan.id, "WP-01", { harness: "fixture" });
  await assert.rejects(studio.engine.dispatch(plan.id, "WP-02"), /limit \(1\)/);
  await studio.engine.cancel(attempt.executionId);
  assert.equal(Object.keys(studio.store.state.executions).length, 1);
});
