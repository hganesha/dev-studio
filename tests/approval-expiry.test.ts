import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { checkedGit } from "../packages/common/fsutil.ts";
import { lapsedApprovals, summarizeInitiative } from "../packages/workflow-runtime/summary.ts";
import { APPROVAL_EXPIRED_REASON, DEFAULT_APPROVAL_TIMEOUT_MINUTES, type AgentInteraction, type WorkPackage } from "../packages/contracts/index.ts";

/**
 * wave3-B4 (Calm Slice 3): a permission request expires when nobody answers it. The engine stamps `expiresAt` from the
 * scoped `approvalTimeoutMinutes` (never later than the attempt's own limit), refuses the request for the agent when it
 * lapses, records why, and refuses a late answer with that reason, also after a restart. Requests recorded before expiry
 * existed carry no `expiresAt` and wait as before. Short, fractional timeouts keep the waits under a few seconds.
 */
process.env.DEVSTUDIO_HARNESS_INTEGRATION = "fixture:acp";
const terminal = (state: string) => ["Succeeded", "Failed", "Cancelled", "Interrupted"].includes(state);
type Platform = Awaited<ReturnType<typeof createPlatform>>;

async function setup(name: string, fixture: NonNullable<WorkPackage["spec"]["execution"]["fixture"]>, opts: { reconcile?: boolean; timeoutMinutes?: number } = {}) {
  const dataDir = join(DATA, name);
  const p = await createPlatform({ dataDir, ...(opts.reconcile === false && { reconcile: false }) });
  const source = join(dataDir, "source");
  mkdirSync(source, { recursive: true });
  await checkedGit(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "base.txt"), "baseline\n");
  await checkedGit(source, "add", "-A");
  await checkedGit(source, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "baseline");
  const repo = await p.registerRepository(source);
  const initiative = await p.createInitiative("Add notes", "Write notes.txt", [repo.id], "feature", { test: "true" });
  const plan = await p.planInitiative(initiative.id);
  const wp = plan.packages[0];
  wp.spec.scope = { writable: ["notes.txt"], protected: [] };
  wp.spec.execution = { ...wp.spec.execution, preferredHarness: "fixture", fallbackHarnesses: [], maxAttempts: 1,
    fixture: { stepDelayMs: 5, edits: [{ path: "notes.txt", content: "hello\n" }], ...fixture } };
  if (opts.timeoutMinutes) wp.spec.execution.timeoutMinutes = opts.timeoutMinutes;
  p.approvePlan(plan.id);
  return { p, plan, wp, initiative, dataDir };
}

const setTimeoutMinutes = (p: Platform, minutes: number) => {
  const { revision } = p.scope.readScope("workspace", "default");
  p.scope.writeScope("workspace", "default", { revision, set: { approvalTimeoutMinutes: minutes } }, "test");
};
const attention = (p: Platform, initiativeId: string) => summarizeInitiative(p.store.state.initiatives[initiativeId], {
  state: p.store.state, readiness: id => p.engine.readiness(id), interactions: id => p.engine.pendingInteractions(id),
  events: id => p.ledger.query({ executionId: id }),
}).attention;
const approvalOf = (p: Platform, executionId: string) =>
  p.engine.pendingInteractions(executionId).find((i): i is Extract<AgentInteraction, { kind: "approval" }> => i.kind === "approval");

test("the approval timeout is a scoped setting: 30 minutes by default, a positive number of minutes when set", async () => {
  const { p, initiative } = await setup("setting", {});
  assert.equal(DEFAULT_APPROVAL_TIMEOUT_MINUTES, 30);
  assert.equal(p.scope.value({ initiativeId: initiative.id }, "approvalTimeoutMinutes").value, 30);
  assert.equal(p.scope.value({ initiativeId: initiative.id }, "approvalTimeoutMinutes").source, "seed");
  assert.equal(p.scope.approvalTimeoutFor(initiative.id), 30);
  for (const bad of [0, -1, "10", 1441, Number.NaN]) {
    const { revision } = p.scope.readScope("workspace", "default");
    assert.throws(() => p.scope.writeScope("workspace", "default", { revision, set: { approvalTimeoutMinutes: bad } }, "test"), /approvalTimeoutMinutes/);
  }
  setTimeoutMinutes(p, 5);
  assert.equal(p.scope.approvalTimeoutFor(initiative.id), 5);
  assert.equal(p.scope.value({ initiativeId: initiative.id }, "approvalTimeoutMinutes").source, "workspace");
});

test("an unanswered approval expires: the agent hears no, carries on, the attention item says why, and a late answer is refused", { timeout: 60_000 }, async () => {
  // the fixture asks a person once (after two policy-decided requests), then waits a few seconds before its edit
  const { p, plan, wp, initiative } = await setup("expires", { acp: { permissions: true }, hangSeconds: 3 });
  setTimeoutMinutes(p, 0.01); // 600 ms
  const ex = await p.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture" });
  await waitFor(() => !!approvalOf(p, ex.executionId)?.expiresAt, 20_000, 10);
  const pending = approvalOf(p, ex.executionId)!;
  const left = Date.parse(pending.expiresAt!) - Date.now();
  assert.ok(left > 0 && left <= 600, `expires within the configured 600 ms (${left} ms left)`);
  const asked = p.ledger.query({ executionId: ex.executionId, type: "agent.approval.requested" }).find(e => (e.payload as { id: string }).id === pending.id)!;
  assert.equal((asked.payload as { expiresAt?: string }).expiresAt, pending.expiresAt, "the ledger records when it expires");
  assert.ok(attention(p, initiative.id).some(a => a.kind === "approval" && a.interactionId === pending.id));

  await waitFor(() => p.ledger.query({ executionId: ex.executionId, type: "agent.interaction.expired" }).length > 0, 10_000, 20);
  const expired = p.ledger.query({ executionId: ex.executionId, type: "agent.interaction.expired" });
  assert.equal(expired.length, 1);
  assert.deepEqual(expired[0].payload, { id: pending.id, kind: "approval", decision: "deny", reason: APPROVAL_EXPIRED_REASON, expiresAt: pending.expiresAt });
  assert.equal(expired[0].actor.type, "system");
  assert.equal(approvalOf(p, ex.executionId), undefined, "the request is no longer open");
  assert.equal(ex.state, "Running", "the agent carries on");

  // while the attempt goes on, the attention item names the expiry, not a timed-out attempt
  const lapsed = attention(p, initiative.id).find(a => a.kind === "approval-lapsed");
  assert.ok(lapsed, "an expired approval raises approval-lapsed while the attempt runs");
  assert.equal(lapsed.interactionId, pending.id);
  assert.match(lapsed.text, /no one answered a permission request \(Review fixture action\) in time, so Studio refused it for the agent/);
  assert.doesNotMatch(lapsed.text, /time limit/);

  await assert.rejects(p.engine.respondToInteraction(ex.executionId, pending.id, { kind: "approval", decision: "approve" }),
    new RegExp(`^Error: ${APPROVAL_EXPIRED_REASON}`));
  assert.equal(p.ledger.query({ executionId: ex.executionId, type: "agent.interaction.responded" }).length, 0, "no person's answer was recorded");

  await waitFor(() => terminal(ex.state), 30_000, 30);
  assert.equal(ex.state, "Succeeded", ex.error);
  const messages = p.ledger.query({ executionId: ex.executionId, type: "agent.message" }).map(e => (e.payload as { text?: string }).text ?? "");
  assert.ok(messages.some(text => /Review fixture action: id-reject_once/.test(text)), "the agent received a rejection and went on");
  // the late answer is still refused with the reason once the attempt has ended
  await assert.rejects(p.engine.respondToInteraction(ex.executionId, pending.id, { kind: "approval", decision: "approve" }),
    new RegExp(APPROVAL_EXPIRED_REASON));
});

test("an approval never expires later than the attempt's own time limit, and an answer before expiry still works", { timeout: 60_000 }, async () => {
  // the 30-minute default would outlive the attempt's one-minute limit
  const { p, plan, wp } = await setup("capped", { acp: { permissions: true } }, { timeoutMinutes: 1 });
  const ex = await p.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture" });
  await waitFor(() => !!approvalOf(p, ex.executionId)?.expiresAt, 20_000, 10);
  const pending = approvalOf(p, ex.executionId)!;
  const started = Date.parse(p.ledger.query({ executionId: ex.executionId, type: "agent.execution.started" })[0].timestamp);
  const expiresAt = Date.parse(pending.expiresAt!);
  assert.ok(expiresAt <= started + 60_000 + 1_000, "capped at the attempt's one-minute limit");
  assert.ok(expiresAt > Date.now() + 30_000, "and not shortened beyond it");
  await p.engine.respondToInteraction(ex.executionId, pending.id, { kind: "approval", decision: "approve" }, "approver");
  await waitFor(() => terminal(ex.state), 30_000, 30);
  assert.equal(ex.state, "Succeeded", ex.error);
  assert.equal(p.ledger.query({ executionId: ex.executionId, type: "agent.interaction.expired" }).length, 0);
  const messages = p.ledger.query({ executionId: ex.executionId, type: "agent.message" }).map(e => (e.payload as { text?: string }).text ?? "");
  assert.ok(messages.some(text => /Review fixture action: id-allow_once/.test(text)));
});

test("restart: an overdue approval is recorded as expired and a late answer refused; one from before expiry existed waits as before", async () => {
  const { p, plan, wp, initiative } = await setup("restart", {}, { reconcile: false });
  const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
  p.store.mutate(s => {
    s.executions["EX-RESTART"] = { executionId: "EX-RESTART", attempt: 1, workPackageId: wp.metadata.id, planId: plan.id, initiativeId: initiative.id,
      harness: "fixture", state: "Running", idempotencyKey: "EX-RESTART", startedAt: at(-120_000), steering: [] } as never;
  });
  const ask = (id: string, expiresAt?: string) => p.ledger.emitEvent({ eventType: "agent.approval.requested", initiativeId: initiative.id, executionId: "EX-RESTART",
    workPackageId: wp.metadata.id, payload: { id, kind: "approval", tool: "command", command: "npm install", ...(expiresAt && { expiresAt }) } });
  ask("INT-OLD");                    // recorded before approval expiry existed
  ask("INT-OVERDUE", at(-1_000));    // its expiry passed while the controller was down
  ask("INT-LATER", at(600_000));     // not due yet: the restart closes it, it did not expire

  // the controller restarts: the same data directory, reconciled on start
  const again = await createPlatform({ dataDir: join(DATA, "restart") });
  const expired = again.ledger.query({ executionId: "EX-RESTART", type: "agent.interaction.expired" });
  assert.deepEqual(expired.map(e => (e.payload as { id: string }).id), ["INT-OVERDUE"]);
  assert.equal((expired[0].payload as { reason: string }).reason, APPROVAL_EXPIRED_REASON);
  assert.equal(again.store.state.executions["EX-RESTART"].state, "Interrupted");
  await assert.rejects(again.engine.respondToInteraction("EX-RESTART", "INT-OVERDUE", { kind: "approval", decision: "approve" }), new RegExp(APPROVAL_EXPIRED_REASON));
  await assert.rejects(again.engine.respondToInteraction("EX-RESTART", "INT-OLD", { kind: "approval", decision: "approve" }), /execution has no active interaction/,
    "an old request is not refused as expired");
  // reconciling again records nothing twice
  await again.engine.reconcile();
  assert.equal(again.ledger.query({ executionId: "EX-RESTART", type: "agent.interaction.expired" }).length, 1);

  const events = again.ledger.query({ executionId: "EX-RESTART" });
  assert.deepEqual(lapsedApprovals(events, true), [{ id: "INT-OLD" }, { id: "INT-OVERDUE", expired: true }, { id: "INT-LATER" }]);
  // an old approval still waits while its attempt runs: nothing expires it
  assert.deepEqual(lapsedApprovals(events.filter(e => (e.payload as { id?: string }).id !== "INT-OVERDUE"), false), []);
});

test("lapsedApprovals counts an expired request at once, before its attempt ends", () => {
  const asked = (id: string) => ({ eventType: "agent.approval.requested", payload: { id, kind: "approval", tool: "command", expiresAt: "2026-01-01T00:00:00.000Z" } });
  const expired = (id: string) => ({ eventType: "agent.interaction.expired", payload: { id, kind: "approval", decision: "deny", reason: APPROVAL_EXPIRED_REASON } });
  assert.deepEqual(lapsedApprovals([asked("a1"), expired("a1")], false), [{ id: "a1", expired: true }]);
  assert.deepEqual(lapsedApprovals([asked("a1"), expired("a1")], false, ["a1"]), [{ id: "a1", expired: true }], "even if a stale list still shows it open");
  assert.deepEqual(lapsedApprovals([asked("a1")], false), [], "an approval not yet expired is not lapsed");
});
