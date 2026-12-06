import { DATA } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { packageKey } from "../packages/persistence/store.ts";
import { attentionList, lapsedApprovals, summarizeInitiative, type SummaryDeps } from "../packages/workflow-runtime/summary.ts";
import { environmentEligibility, previewEligibility, runnerEligibility, smallestWorkload, type RunnerDetail } from "../apps/studio-web/src/runnerReadiness.ts";

/**
 * wave2-B5: the four eligibility words on Environments and Runners, and durable attention links for an unavailable runner, an
 * approval nobody answered and a partial rollback. Browser coverage of the same words and links is in ui-flow.
 */
const runner = (runnerId: string, extra: Partial<RunnerDetail> = {}): RunnerDetail =>
  ({ runnerId, status: "ready", capacity: { cpu: 8, memoryGB: 16 }, reserved: { cpu: 0, memoryGB: 0 }, ...extra });
const smallest = smallestWorkload({ a: { cpu: 2, memoryGB: 4 }, b: { cpu: 4, memoryGB: 8 } });

test("a runner's word comes from its status, heartbeat, job channel, probes and what its leases hold", () => {
  assert.deepEqual(smallest, { cpu: 2, memoryGB: 4 });
  const word = (r: RunnerDetail) => runnerEligibility(r, smallest).state;
  assert.equal(word(runner("free")), "can-run");
  assert.match(runnerEligibility(runner("free"), smallest).reason, /^8 vCPU and 16 GB free\.$/);
  assert.equal(word(runner("declared", { declaredOnly: true, poolId: "vmss" })), "runner-offline");
  assert.match(runnerEligibility(runner("declared", { declaredOnly: true, poolId: "vmss" })).reason, /pool vmss.*no runner daemon has connected/);
  assert.equal(word(runner("gone", { status: "offline" })), "runner-offline");
  assert.equal(word(runner("leaving", { status: "draining" })), "runner-offline");
  assert.equal(word(runner("quiet", { jobTransport: "pull-v1", executionUnavailable: "runner job channel is offline or disabled" })), "runner-offline",
    "a daemon on the job transport whose channel went quiet is offline");
  assert.equal(word(runner("old", { executionUnavailable: "runner job channel is offline or disabled" })), "needs-setup",
    "a daemon that never offered the job transport needs a newer daemon");
  assert.equal(word(runner("no-agent", { integrationProbes: { "codex.exec": { ok: false }, "claude.cli": { ok: false } } })), "needs-setup");
  assert.equal(word(runner("one-agent", { integrationProbes: { "codex.exec": { ok: false }, "claude.cli": { ok: true } } })), "can-run");
  assert.equal(word(runner("busy", { status: "busy" })), "waiting-capacity");
  const full = runner("full", { reserved: { cpu: 7, memoryGB: 10 } });
  assert.equal(word(full), "waiting-capacity", "1 vCPU left is less than the smallest workload");
  assert.match(runnerEligibility(full, smallest).reason, /Active leases hold 7 of 8 vCPU and 10 of 16 GB/);
  assert.equal(word(runner("half", { reserved: { cpu: 4, memoryGB: 8 } })), "can-run");
  assert.equal(runnerEligibility(runner("tiny", { capacity: { cpu: 1, memoryGB: 1 } }), smallest).state, "can-run",
    "with nothing reserved, waiting would not help, so it is never called waiting for capacity");
});

test("a named environment takes the best word among the runners it covers, and needs setup when it covers none", () => {
  const runners = [runner("local", { local: true, runtimes: ["native"], poolId: "local" } as any), runner("local-docker", { local: true, runtimes: ["docker"], poolId: "local", status: "offline" } as any),
    runner("build-1", { runtimes: ["docker"], poolId: "build", status: "offline" }), runner("build-2", { runtimes: ["docker"], poolId: "build", reserved: { cpu: 8, memoryGB: 16 } }),
    runner("vmss-01", { runtimes: ["vmss-docker"], poolId: "vmss", declaredOnly: true })];
  const word = (env: { runtime: string; pool?: string }) => environmentEligibility(env, runners as any, smallest);
  assert.equal(word({ runtime: "native" }).state, "can-run");
  assert.equal(word({ runtime: "docker" }).state, "runner-offline", "this machine's Docker runner is offline");
  assert.equal(word({ runtime: "remote", pool: "build" }).state, "waiting-capacity", "one daemon is full, the other offline: waiting beats offline");
  assert.equal(word({ runtime: "remote", pool: "vmss" }).state, "runner-offline");
  const none = word({ runtime: "remote", pool: "gpu" });
  assert.equal(none.state, "needs-setup");
  assert.match(none.reason, /No runner daemon in the pool gpu is registered or declared/);
  assert.match(word({ runtime: "native", pool: "build" }).reason, /This machine has no native runner in the pool build/);
});

test("a preview judges each candidate the way dispatch does: fit first, then liveness, then capacity", () => {
  const compiled = (candidates: { runnerId: string; runtime?: string; rejections?: string[] }[]) =>
    ({ status: "compiled", physicalPlan: { candidates: candidates.map(c => ({ runtime: "docker", rejections: [], ...c })) } });
  const inventory = [runner("live"), runner("declared", { declaredOnly: true }), runner("quiet", { jobTransport: "pull-v1", executionUnavailable: "x" }),
    runner("full", { reserved: { cpu: 6, memoryGB: 12 } }), runner("small", { capacity: { cpu: 2, memoryGB: 7 } })];
  const capacity = (free: string, need: string) => `insufficient capacity: free ${free} < ${need}`;
  assert.equal(previewEligibility(compiled([{ runnerId: "declared" }, { runnerId: "live" }]), inventory).state, "can-run",
    "any live eligible candidate counts, even when the planner's first choice is a declared member");
  assert.equal(previewEligibility(compiled([{ runnerId: "live" }]), inventory).runnerId, "live");
  const offline = previewEligibility(compiled([{ runnerId: "declared" }]), inventory);
  assert.equal(offline.state, "runner-offline");
  assert.match(offline.reason, /no runner daemon has connected/);
  assert.equal(previewEligibility(compiled([{ runnerId: "quiet" }]), inventory).state, "runner-offline");
  assert.equal(previewEligibility(compiled([{ runnerId: "gone", rejections: ["runner status offline"] }]), inventory).state, "runner-offline");
  const waiting = previewEligibility(compiled([{ runnerId: "full", rejections: [capacity("2 vCPU / 4 GB", "4 vCPU / 8 GB")] }]), inventory);
  assert.equal(waiting.state, "waiting-capacity");
  assert.match(waiting.reason, /full fits it once a run ends: active leases hold 6 vCPU and 12 GB/);
  const tooSmall = previewEligibility(compiled([{ runnerId: "small", rejections: [capacity("2 vCPU / 7 GB", "4 vCPU / 8 GB")] }]), inventory);
  assert.equal(tooSmall.state, "needs-setup", "waiting never helps a runner that is too small in all");
  assert.match(tooSmall.reason, /small has 2 vCPU and 7 GB in all; this needs 4 vCPU and 8 GB/);
  const setup = previewEligibility(compiled([{ runnerId: "live", rejections: ["platform darwin-arm64 ≠ linux-amd64", "native toolchain missing: x"] },
    { runnerId: "full", rejections: ["hardware 'gpu' unavailable", capacity("2 vCPU / 4 GB", "4 vCPU / 8 GB")] }]), inventory);
  assert.equal(setup.state, "needs-setup", "a fit problem outranks a capacity or liveness one");
  assert.equal(setup.runnerId, "full", "the closest candidate (fewest things missing) is named");
  assert.equal(previewEligibility({ status: "blocked", blockedReasons: ["hardware.gpu: hardware allocation requires explicit approval"] }, inventory).reason,
    "hardware.gpu: hardware allocation requires explicit approval");
  assert.equal(previewEligibility(compiled([]), inventory).state, "needs-setup");
});

// ── attention ──
const wp = (id: string): any => ({ metadata: { id, initiativeId: "I1", revision: 1 }, spec: { title: `Step ${id}`, repositories: [{ id: "R1" }], dependencies: [], execution: { maxAttempts: 3 } } });
const make = (opts: { states?: Record<string, string>; executions?: any[]; groups?: any[]; batches?: any[]; target?: string; status?: string;
  runners?: any[]; events?: Record<string, any[]>; interactions?: Record<string, any[]>; losses?: { runnerId: string; at: string; executionIds: string[] }[] } = {}) => {
  const ini: any = { id: "I1", title: "Add greeting", status: opts.status ?? "approved", planId: "P1" };
  const plan: any = { id: "P1", initiativeId: "I1", approved: true, packages: [wp("WP-01"), wp("WP-02")],
    ...(opts.target && { executionTarget: { runnerId: opts.target, runtime: "docker", platform: { os: "linux", architecture: "amd64" } } }) };
  const state: any = { repositories: { R1: { id: "R1", name: "api" } }, initiatives: { I1: ini }, plans: { P1: plan },
    packageStates: Object.fromEntries(Object.entries(opts.states ?? {}).map(([id, s]) => [packageKey("P1", id), { state: s, planId: "P1", history: [] }])),
    executions: Object.fromEntries((opts.executions ?? []).map(e => [e.executionId, e])), batches: Object.fromEntries((opts.batches ?? []).map(b => [b.id, b])),
    deliveries: {}, deliveryGroups: Object.fromEntries((opts.groups ?? []).map(g => [g.id, g])) };
  const deps: SummaryDeps = { state, readiness: () => [], interactions: id => opts.interactions?.[id] ?? [],
    ...(opts.runners && { runners: () => opts.runners! }), ...(opts.events && { events: (id: string) => opts.events![id] ?? [] }),
    ...(opts.losses && { runnerLosses: () => opts.losses! }) };
  return { deps, summary: () => summarizeInitiative(ini, deps) };
};
const exec = (id: string, wpId: string, state: string, extra: object = {}) => ({ executionId: id, planId: "P1", workPackageId: wpId, attempt: 1, state, ...extra });

test("a runner going away under a queued or running attempt links to that exact attempt", () => {
  const runners = [{ runnerId: "builder-07", status: "offline" }, { runnerId: "local", status: "ready" }];
  const s = make({ states: { "WP-01": "Running", "WP-02": "Provisioning" }, runners,
    executions: [exec("E1", "WP-01", "Running", { placement: { runnerId: "builder-07", runtime: "remote" } }), exec("E2", "WP-02", "Requested", { dispatchOptions: { runnerId: "builder-07" } }),
      exec("E3", "WP-01", "Running", { attempt: 0, placement: { runnerId: "local", runtime: "native" } })] }).summary();
  const items = s.attention.filter(a => a.kind === "runner-unavailable");
  assert.deepEqual(items.map(a => a.text), ["Step WP-01 was running on runner builder-07, which is offline", "Step WP-02 is queued for runner builder-07, which is offline"]);
  assert.equal(items[0].link, "#/work/I1/run?pkg=WP-01&ex=E1");
  assert.equal(items[1].link, "#/work/I1/run?pkg=WP-02&ex=E2");
  assert.deepEqual([items[0].runnerId, items[0].executionId], ["builder-07", "E1"]);
  assert.equal(make({ states: { "WP-01": "Running" }, executions: [exec("E1", "WP-01", "Running", { placement: { runnerId: "builder-07" } })] }).summary()
    .attention.some(a => a.kind === "runner-unavailable"), false, "without the inventory nothing is claimed");
  for (const [why, r] of [["is no longer registered", undefined], ["has no connected runner daemon", { declaredOnly: true }], ["is draining", { status: "draining" }],
    ["is not taking jobs: its job channel is offline", { executionUnavailable: "runner job channel is offline or disabled" }]] as const) {
    const t = make({ states: { "WP-01": "Running" }, runners: r ? [{ runnerId: "b", status: "ready", ...r }] : [],
      executions: [exec("E1", "WP-01", "Running", { placement: { runnerId: "b" } })] }).summary();
    assert.equal(t.attention.find(a => a.kind === "runner-unavailable")?.text, `Step WP-01 was running on runner b, which ${why}`);
  }
  const starting = make({ states: { "WP-01": "Provisioning" }, runners: [], executions: [exec("E1", "WP-01", "Provisioning", { placement: { runnerId: "b" } })] }).summary();
  assert.equal(starting.attention.find(a => a.kind === "runner-unavailable")?.text, "Step WP-01 was starting on runner b, which is no longer registered");
  const healthy = make({ states: { "WP-01": "Running" }, runners: [{ runnerId: "b", status: "busy" }], executions: [exec("E1", "WP-01", "Running", { placement: { runnerId: "b" } })] }).summary();
  assert.equal(healthy.attention.length, 0, "a busy runner still runs what it holds");
  assert.equal(make({ states: { "WP-01": "Failed" }, runners, executions: [exec("E1", "WP-01", "Failed", { placement: { runnerId: "builder-07" } })] }).summary()
    .attention.some(a => a.kind === "runner-unavailable"), false, "a finished attempt no longer depends on its runner");
});

test("an attempt a pull runner lost keeps its item after the runner reconnects, and says when contact was lost", () => {
  const lostAt = "2026-12-06T09:41:07.000Z";
  const losses = [{ runnerId: "b", at: "2026-12-06T08:00:00.000Z", executionIds: ["E0"] }, { runnerId: "b", at: lostAt, executionIds: ["E1"] }];
  const running = (runners: any[], more: object = {}) => make({ states: { "WP-01": "Running" }, runners, losses,
    executions: [exec("E1", "WP-01", "Running", { placement: { runnerId: "b", runtime: "remote" } })], ...more }).summary().attention.filter(a => a.kind === "runner-unavailable");
  // still down: the item says when Studio lost contact, and why the runner is unavailable now
  const [down] = running([{ runnerId: "b", status: "ready", executionUnavailable: "runner job channel is offline or disabled" }]);
  assert.equal(down.text, "Step WP-01 was running on runner b when Studio lost contact with it at 09:41 UTC; the runner is not taking jobs: its job channel is offline. Retry the step or cancel the attempt.");
  assert.equal(down.link, "#/work/I1/run?pkg=WP-01&ex=E1");
  // back: without the loss this attempt would raise nothing, but its assignment was revoked
  const [back] = running([{ runnerId: "b", status: "ready" }]);
  assert.match(back.text, /lost contact with it at 09:41 UTC; the runner is back, but its assignment for this attempt was revoked/);
  assert.equal(back.runnerId, "b");
  assert.deepEqual(make({ states: { "WP-01": "Running" }, runners: [{ runnerId: "b", status: "ready" }], losses: [{ runnerId: "b", at: lostAt, executionIds: ["E9"] }],
    executions: [exec("E1", "WP-01", "Running", { placement: { runnerId: "b" } })] }).summary().attention, [], "a loss that did not hold this attempt says nothing about it");
  assert.equal(make({ states: { "WP-01": "Failed" }, runners: [{ runnerId: "b", status: "ready" }], losses,
    executions: [exec("E1", "WP-01", "Failed", { placement: { runnerId: "b" } })] }).summary().attention.some(a => a.kind === "runner-unavailable"), false,
    "an attempt that already ended no longer depends on its runner");
});

test("steps waiting on the runner the plan was approved for link to that runner in Runner Center", () => {
  const s = make({ target: "builder-07", runners: [{ runnerId: "builder-07", status: "offline" }] }).summary();
  const item = s.attention.find(a => a.kind === "runner-unavailable")!;
  assert.equal(item.text, "2 steps are waiting to run on runner builder-07, which is offline");
  assert.equal(item.link, "#/runners?runner=builder-07");
  assert.deepEqual([item.runnerId, item.packageId], ["builder-07", "WP-01"]);
  const one = make({ target: "builder-07", states: { "WP-01": "IntegrationQueued" }, runners: [] }).summary();
  assert.equal(one.attention.find(a => a.kind === "runner-unavailable")?.text, "Step WP-02 is waiting to run on runner builder-07, which is no longer registered");
  assert.equal(make({ target: "builder-07", runners: [{ runnerId: "builder-07", status: "ready" }] }).summary().attention.length, 0);
  // an attempt already flagged on the same runner is enough: one item, at the attempt
  const both = make({ target: "builder-07", states: { "WP-01": "Running" }, runners: [{ runnerId: "builder-07", status: "offline" }],
    executions: [exec("E1", "WP-01", "Running")] }).summary();
  assert.deepEqual(both.attention.filter(a => a.kind === "runner-unavailable").map(a => a.link), ["#/work/I1/run?pkg=WP-01&ex=E1"]);
});

test("a permission request that closed with no answer from a person links to its attempt and request", () => {
  const asked = (id: string, reason?: string) => ({ eventType: "agent.approval.requested", payload: { id, kind: "approval", tool: "command", ...(reason && { reason }) } });
  const answered = (id: string) => ({ eventType: "agent.interaction.responded", payload: { id, kind: "approval", decision: "approve" } });
  const closed = (id: string, decision?: string) => ({ eventType: "agent.interaction.resolved", payload: { id, ...(decision && { decision }) } });
  assert.deepEqual(lapsedApprovals([asked("a1", "npm install"), asked("a2"), answered("a2")], true), [{ id: "a1", reason: "npm install" }]);
  assert.deepEqual(lapsedApprovals([asked("a1")], false), [], "while the attempt runs, an open request is not lapsed");
  assert.deepEqual(lapsedApprovals([asked("a1"), closed("a1")], false), [], "a close without a cancellation may be the answer arriving");
  assert.deepEqual(lapsedApprovals([asked("a1"), closed("a1", "cancelled")], false), [{ id: "a1" }], "the harness withdrew it while the attempt went on");
  assert.deepEqual(lapsedApprovals([asked("a1")], true, ["a1"]), [], "a request still open is never lapsed");
  assert.deepEqual(lapsedApprovals([{ eventType: "agent.approval.requested", payload: { type: "approval.requested", text: "old style" } }], true), [],
    "an event with no request id cannot be linked, so it is not claimed");

  const failed = make({ states: { "WP-01": "Interrupted" }, executions: [exec("E1", "WP-01", "Interrupted")],
    events: { E1: [asked("a0", "rm -rf build"), asked("a1", "npm install"), { eventType: "agent.execution.interrupted", payload: { reason: "controller restart reconciliation" } }] } }).summary();
  const item = failed.attention.find(a => a.kind === "approval-lapsed")!;
  assert.equal(item.text, "Step WP-01: a permission request (npm install) and 1 more closed before anyone answered");
  assert.equal(item.link, "#/work/I1/run?pkg=WP-01&ex=E1&interaction=a1");
  assert.ok(failed.attention.some(a => a.kind === "failed"), "the attempt's own outcome is still reported");

  const expired = make({ states: { "WP-01": "Interrupted" }, executions: [exec("E1", "WP-01", "Interrupted")],
    events: { E1: [asked("a1", "npm install"), { eventType: "agent.execution.interrupted", payload: { reason: "timeout budget exceeded" } }] } }).summary();
  assert.equal(expired.attention.find(a => a.kind === "approval-lapsed")?.text,
    "Step WP-01: a permission request (npm install) expired when the attempt reached its time limit before anyone answered");

  for (const state of ["Succeeded", "Cancelled"]) {
    const s = make({ states: { "WP-01": state === "Succeeded" ? "IntegrationQueued" : "Failed" }, executions: [exec("E1", "WP-01", state)], events: { E1: [asked("a1")] } }).summary();
    assert.equal(s.attention.some(a => a.kind === "approval-lapsed"), false, `a ${state} attempt does not raise it`);
  }
  const retried = make({ states: { "WP-01": "Running" }, executions: [exec("E1", "WP-01", "Failed"), exec("E2", "WP-01", "Running", { attempt: 2 })], events: { E1: [asked("a1")] } }).summary();
  assert.equal(retried.attention.some(a => a.kind === "approval-lapsed"), false, "a newer attempt replaces it");
});

test("a partial rollback has its own kind, links to its group, and keeps the task open until it is cleaned up", () => {
  const detail = "web could not be delivered: HTTP 503. Some of it could not be undone and needs cleaning up by hand: api: the branch still has the delivered commit.";
  const group = (state: string) => ({ id: "G1", initiativeId: "I1", batchIds: ["B1", "B2"], state, detail, createdAt: "2026-01-01", updatedAt: "2026-01-02" });
  const batch = (id: string, state: string) => ({ id, initiativeId: "I1", state, steps: [], createdAt: "2026-01-01", groupId: "G1" });
  // every step still counts as delivered (the undo failed everywhere): before, this read "Delivered." with nothing to do
  const s = make({ status: "delivered", states: { "WP-01": "Delivered", "WP-02": "Delivered" }, batches: [batch("B1", "published"), batch("B2", "published")], groups: [group("partial")] }).summary();
  assert.equal(s.stage, "deliver");
  assert.equal(s.headline, "The last delivery only partly went through. See what is left to clean up.");
  assert.equal(s.nextAction?.label, "Try delivering again");
  const item = s.attention.find(a => a.kind === "partial-rollback")!;
  assert.equal(item.text, `Part of the delivery is still in place. ${detail}`);
  assert.equal(item.link, "#/work/I1/deliver?group=G1");
  assert.equal(s.attention.some(a => a.kind === "integration-failed"), false);
  assert.ok(attentionList(make({ status: "delivered", states: { "WP-01": "Delivered", "WP-02": "Delivered" }, groups: [group("partial")] }).deps).some(a => a.kind === "partial-rollback"));
  const clean = make({ status: "delivered", states: { "WP-01": "Delivered", "WP-02": "Delivered" }, groups: [group("published")] }).summary();
  assert.equal(clean.stage, "done", "once the retry delivers, the task is done");
});

test("the inbox orders the new kinds beside their neighbours", () => {
  const { deps } = make({ states: { "WP-01": "Interrupted", "WP-02": "Running" }, runners: [{ runnerId: "b", status: "offline" }],
    executions: [exec("E1", "WP-01", "Interrupted"), exec("E2", "WP-02", "Running", { placement: { runnerId: "b" } })],
    events: { E1: [{ eventType: "agent.approval.requested", payload: { id: "a1", kind: "approval" } }] }, interactions: { E2: [{ id: "q1", kind: "question", questions: [] }] } });
  assert.deepEqual(attentionList(deps).map(a => a.kind), ["question", "approval-lapsed", "runner-unavailable", "failed"]);
});

test("the attention route wires the inventory and the ledger in", async () => {
  const { createPlatform } = await import("../apps/control-plane/src/platform.ts");
  const { registerRoutes } = await import("../apps/control-plane/src/routes.ts");
  const studio = await createPlatform({ dataDir: DATA });
  const app = Fastify(); await registerRoutes(app, studio);
  const now = new Date().toISOString();
  studio.store.mutate(s => {
    s.runners["builder-07"] = { runnerId: "builder-07", poolId: "build", platform: { os: "linux", architecture: "amd64" }, runtimes: ["docker"], installedComponents: [], cachedImages: [],
      capacity: { cpu: 8, memoryGB: 16, diskGB: 50 }, hardwareCapabilities: [], securityProfiles: ["standard"], networkProfiles: ["restricted"], status: "offline", lastHeartbeat: now };
    s.repositories.R1 = { id: "R1", name: "api" } as any;
    s.initiatives.I1 = { id: "I1", title: "Seeded", status: "approved", planId: "P1", repositoryIds: ["R1"] } as any;
    s.plans.P1 = { id: "P1", initiativeId: "I1", approved: true, revision: 1, conflicts: [], packages: [wp("WP-01"), wp("WP-02")].map(w => ({ ...w, spec: { ...w.spec, scope: { writable: [w.metadata.id], protected: [] } } })) } as any;
    s.packageStates[packageKey("P1", "WP-01")] = { state: "Running", planId: "P1", history: [] } as any;
    s.packageStates[packageKey("P1", "WP-02")] = { state: "Interrupted", planId: "P1", history: [] } as any;
    s.executions.E1 = { ...exec("E1", "WP-01", "Running"), initiativeId: "I1", placement: { runnerId: "builder-07", runtime: "remote" }, steering: [] } as any;
    s.executions.E2 = { ...exec("E2", "WP-02", "Interrupted"), initiativeId: "I1", steering: [] } as any;
  });
  studio.ledger.emitEvent({ eventType: "agent.approval.requested", initiativeId: "I1", executionId: "E2", workPackageId: "WP-02", payload: { id: "INT-1", kind: "approval", reason: "npm install" } });
  const res = await app.inject({ method: "GET", url: "/api/attention" });
  assert.equal(res.statusCode, 200, res.body);
  const items = res.json<any[]>().filter(a => a.initiativeId === "I1");
  assert.deepEqual(items.map(a => [a.kind, a.link]), [
    ["approval-lapsed", "#/work/I1/run?pkg=WP-02&ex=E2&interaction=INT-1"],
    ["runner-unavailable", "#/work/I1/run?pkg=WP-01&ex=E1"],
    ["failed", "#/work/I1/run?pkg=WP-02&ex=E2"]]);
  await app.close();
});
