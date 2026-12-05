// Drive the same API as the Cockpit, including one approval, steering, recovery and delivery.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import type { ExecutionAttempt, WorkPackageState } from "../packages/contracts/index.ts";

const server = Fastify();
let base = process.env.B;
if (!base) {
  process.env.DEVSTUDIO_DATA = mkdtempSync(join(tmpdir(), "devstudio-acp-demo-"));
  process.env.DEVSTUDIO_HARNESS_INTEGRATION = "fixture:acp";
  const { createPlatform } = await import("../apps/control-plane/src/platform.ts");
  const { registerRoutes } = await import("../apps/control-plane/src/routes.ts");
  const studio = await createPlatform();
  await registerRoutes(server, studio);
  base = await server.listen({ host: "127.0.0.1", port: 0 }) + "/api";
  console.log("Demo workspace", studio.dataDir);
}

async function api(path: string, body?: object) {
  const response = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(path + " returned " + response.status + " " + await response.text());
  return response.json();
}

try {
  const repos = await api("/demo/bootstrap", {});
  const repository = repos.find((r: { name: string }) => r.name === "node-service");
  const initiative = await api("/initiatives", { title: "Greeting helpers", workflow: "demo",
    objective: "Add farewell and shout helpers and document the API", repositoryIds: [repository.id] });
  const plan = await api(`/initiatives/${initiative.id}/plan`, {});
  const path = "/plans/" + plan.id;
  await api(path + "/approve", {});
  let steered = false, approved = false;
  for (const ids of [["WP-01", "WP-02"], ["WP-03"]]) {
    const started = await api(path + "/dispatch-ready", {});
    assert.deepEqual(started.map((e: ExecutionAttempt) => e.workPackageId).sort(), ids);
    const deadline = Date.now() + 180_000;
    while (true) {
      const snapshot = await api(path);
      const states = ids.map(id => snapshot.states[id].state as WorkPackageState);
      if (states.every(state => state === "IntegrationQueued")) break;
      const failed = ids.find((id, index) => states[index] === "Failed" &&
        !(id === "WP-02" && snapshot.executions.filter((e: ExecutionAttempt) => e.workPackageId === id).length === 1 &&
          snapshot.executions.find((e: ExecutionAttempt) => e.workPackageId === id)?.checkpointRef));
      if (failed || states.some(state => ["Blocked", "Cancelled", "ApprovalRequired"].includes(state)) || Date.now() >= deadline) {
        throw new Error("Demo work did not reach integration: " + JSON.stringify(snapshot.executions));
      }
      const active = snapshot.executions.find((e: ExecutionAttempt) => e.workPackageId === "WP-01" && e.state === "Running");
      if (active && !approved) {
        const run = await api("/executions/" + active.executionId);
        const request = run.interactions.find((i: { kind: string }) => i.kind === "approval");
        if (request) {
          if (!steered) {
            const result = await api(`/executions/${active.executionId}/steer`, { instruction: "Summarize the verified changes after this turn." });
            assert.equal(result.delivery, "live");
            steered = true;
          }
          await api(`/executions/${active.executionId}/interactions/${encodeURIComponent(request.id)}/approval`, { decision: "approve" });
          approved = true;
        }
      }
      await delay(200);
    }
    const batch = await api("/integration/enqueue", { initiativeId: initiative.id, planId: plan.id });
    const deliveryDeadline = Date.now() + 90_000;
    for (;;) {
      const current = (await api("/integration/batches")).find((b: { id: string }) => b.id === batch.id);
      if (current.state === "published") break;
      if (current.state === "failed" || Date.now() > deliveryDeadline) throw new Error("Integration failed: " + JSON.stringify(current));
      await delay(200);
    }
    console.log("Delivered", ids.join(", "), "in", batch.id);
  }
  const result = await api(path);
  const attempts: ExecutionAttempt[] = result.executions;
  // An explicitly supplied server may still be set to the legacy fixture. The standalone demo requires ACP.
  if (!process.env.B || attempts.some(e => e.integration?.id === "fixture.acp")) {
    assert.ok(attempts.every(e => e.integration?.id === "fixture.acp" && e.integration.protocolVersion === 1));
    assert.ok(approved && steered, "one approval and a between-turn steer");
    const first = attempts.find(e => e.workPackageId === "WP-01")!;
    assert.deepEqual(first.availableCommands?.["fixture-root"].map(c => c.name), ["inspect", "verify"]);
    const detail = await api("/executions/" + first.executionId);
    assert.ok(detail.events.some((e: { payload: { text?: string } }) => e.payload.text?.startsWith("received steering: ")),
      "the agent received the instruction on its next turn");
  }
  assert.ok(attempts.some(e => e.workPackageId === "WP-02" && e.attempt === 2 && e.state === "Succeeded"), "checkpoint recovery");
  console.log(plan.id, "completed with", attempts.length, "attempts on", attempts[0].integration?.id);
} finally {
  await server.close();
}
