import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { checkedGit } from "../packages/common/fsutil.ts";
import { packageKey } from "../packages/persistence/store.ts";
import type { ExecutionAttempt, WorkPackage } from "../packages/contracts/index.ts";
import Fastify from "fastify";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { steeringModes } from "../apps/control-plane/src/harness-integrations.ts";

process.env.DEVSTUDIO_HARNESS_INTEGRATION = "fixture:acp";
const terminal = (state: string) => ["Succeeded", "Failed", "Cancelled", "Interrupted"].includes(state);

async function setup(name: string, fixture: NonNullable<WorkPackage["spec"]["execution"]["fixture"]>, maxAttempts: number) {
  const p = await createPlatform({ dataDir: DATA });
  const source = join(DATA, name);
  mkdirSync(source);
  await checkedGit(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "base.txt"), "baseline\n");
  await checkedGit(source, "add", "-A");
  await checkedGit(source, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "baseline");
  const repo = await p.registerRepository(source);
  const initiative = await p.createInitiative("Add notes", "Write notes.txt", [repo.id], "feature", { test: "true" });
  const plan = await p.planInitiative(initiative.id);
  const wp = plan.packages[0];
  wp.spec.scope = { writable: ["notes.txt"], protected: [] };
  wp.spec.execution = { ...wp.spec.execution, preferredHarness: "fixture", fallbackHarnesses: [], maxAttempts, fixture: { stepDelayMs: 5, ...fixture } };
  p.approvePlan(plan.id);
  return { p, plan, wp };
}

test("an ACP agent that cancels its own turn fails the attempt and is verified and retried; a Studio cancel is still Cancelled", { timeout: 60_000 }, async t => {
  await t.test("agent-originated cancel", async () => {
    const { p, plan, wp } = await setup("agent-cancel", { acp: { stopReason: "cancelled" }, edits: [{ path: "notes.txt", content: "hello\n" }] }, 2);
    const first = await p.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture" });
    const attempts = () => Object.values(p.store.state.executions).filter(e => e.planId === plan.id) as ExecutionAttempt[];
    await waitFor(() => attempts().length === 2 && attempts().every(e => terminal(e.state)), 30_000, 30);
    assert.equal(first.integration?.id, "fixture.acp");
    assert.equal(first.state, "Failed", first.error);
    assert.match(first.error!, /the agent cancelled its own turn/);
    const events = p.ledger.query({ executionId: first.executionId });
    assert.ok(events.some(e => e.eventType === "verification.completed"), "the changes were verified, not only checkpointed");
    assert.ok(first.changeSetId, "the change set was recorded");
    const completed = events.filter(e => e.eventType === "agent.execution.completed").at(-1)!.payload as { outcome: string };
    assert.equal(completed.outcome, "failed");
    assert.ok(!events.some(e => e.eventType === "agent.execution.interrupted"), "nothing was recorded as a requested cancel");
    const history = p.store.state.packageStates[packageKey(plan.id, wp.metadata.id)].history;
    assert.ok(history.some(h => h.to === "RepairRequired" && h.note?.endsWith(`from ${first.checkpointRef}`)), "retried from the failed attempt's checkpoint");
    assert.ok(!history.some(h => h.note === "cancelled by request"));
    assert.equal(attempts().find(e => e.attempt === 2)!.state, "Failed");
  });

  await t.test("Studio-requested cancel", async () => {
    const { p, plan, wp } = await setup("studio-cancel", { hangSeconds: 20 }, 2);
    const ex = await p.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture" });
    await waitFor(() => ex.state === "Running", 20_000, 20);
    await p.engine.cancel(ex.executionId);
    await waitFor(() => terminal(ex.state), 20_000, 20);
    assert.equal(ex.state, "Cancelled", ex.error);
    assert.equal(p.store.state.packageStates[packageKey(plan.id, wp.metadata.id)].state, "Cancelled");
    assert.equal(Object.values(p.store.state.executions).filter(e => e.planId === plan.id).length, 1, "a requested cancel is not retried");
  });
});

// wave2-B3: the run view offers only the steering choices the attempt's integration supports, and records each with who chose it
test("steering choices follow the attempt's integration, and an ACP run takes an interrupt-and-steer through the run view's API", { timeout: 60_000 }, async () => {
  const running = (id?: string) => ({ state: "Running" as const, harness: "fixture" as const, ...(id && { integration: { id, requested: "auto", reason: "" } as ExecutionAttempt["integration"] }) });
  assert.deepEqual(steeringModes(running("fixture.acp")), ["next-turn", "interrupt"], "ACP: the next turn of the session, or interrupt and steer");
  assert.deepEqual(steeringModes(running("codex.app-server")), ["now"], "App Server joins the open turn");
  for (const cli of ["claude.cli", "codex.exec", "opencode.cli", "pi.cli"]) assert.deepEqual(steeringModes(running(cli)), ["next-attempt"], `${cli} waits for the next attempt`);
  assert.deepEqual(steeringModes({ ...running("fixture.acp"), state: "Failed" }), ["next-attempt"]);
  assert.deepEqual(steeringModes({ ...running("fixture.acp"), state: "Succeeded" }), []);

  const { p, plan, wp } = await setup("interrupt-steer", { hangSeconds: 20 }, 1);
  const app = Fastify();
  await registerRoutes(app, p);
  try {
    const ex = await p.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture" });
    await waitFor(() => ex.state === "Running", 20_000, 20);
    assert.equal(ex.integration?.id, "fixture.acp");
    const detail = (await app.inject({ method: "GET", url: `/api/executions/${ex.executionId}` })).json();
    assert.deepEqual(detail.steeringModes, ["next-turn", "interrupt"]);
    const steer = (body: object) => app.inject({ method: "POST", url: `/api/executions/${ex.executionId}/steer`, payload: body });
    const refused = await steer({ instruction: "Hurry up", mode: "now" });
    assert.equal(refused.statusCode, 400);
    assert.match(refused.json().error, /supports next-turn, interrupt, not now/);
    const sent = await steer({ instruction: "Stop waiting and write the notes", mode: "interrupt" });
    assert.equal(sent.statusCode, 200, sent.body);
    assert.deepEqual(sent.json(), { ok: true, delivery: "live", mode: "interrupt" });
    await waitFor(() => terminal(ex.state), 20_000, 20);
    assert.notEqual(ex.state, "Cancelled", "an interruption Studio asked for is not a cancel");
    assert.doesNotMatch(ex.error ?? "", /cancelled its own turn/);
    const events = p.ledger.query({ executionId: ex.executionId });
    assert.ok(events.some(e => e.eventType === "agent.message" && JSON.stringify(e.payload).includes("received steering: Stop waiting and write the notes")),
      "the agent was prompted with the instruction after its turn stopped");
    assert.equal(ex.steeringChoices?.length, 1);
    const [choice] = ex.steeringChoices!;
    assert.deepEqual({ ...choice, at: undefined }, { mode: "interrupt", instruction: "Stop waiting and write the notes", by: "studio-user", delivery: "live", at: undefined });
    const submitted = events.find(e => e.eventType === "agent.steering.submitted")!;
    assert.deepEqual([(submitted.payload as { mode?: string }).mode, submitted.actor?.identity], ["interrupt", "studio-user"]);
  } finally {
    await app.close();
  }
});
