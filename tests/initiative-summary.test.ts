import "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { packageKey } from "../packages/persistence/store.ts";
import { attentionList, deliveryView, summarizeInitiative, type SummaryDeps } from "../packages/workflow-runtime/summary.ts";

const wp = (id: string, deps: string[] = [], maxAttempts = 2, repo = "R1"): any => ({
  metadata: { id, initiativeId: "I1", revision: 1 },
  spec: { title: `Step ${id}`, repositories: [{ id: repo }], dependencies: deps.map((package_) => ({ package: package_, condition: "integrated" })), execution: { maxAttempts } },
});
const make = (opts: { repos?: [string, string]; approved?: boolean; states?: Record<string, string>; executions?: any[]; batches?: any[]; groups?: any[]; deliveries?: any[]; status?: string; plan?: boolean; interactions?: Record<string, any[]>; ready?: string[] } = {}) => {
  const ini: any = { id: "I1", title: "Add greeting", status: opts.status ?? "approved", planId: opts.plan === false ? undefined : "P1" };
  const plan: any = { id: "P1", initiativeId: "I1", approved: opts.approved ?? true, packages: [wp("WP-01", [], 2, opts.repos?.[0]), wp("WP-02", ["WP-01"], 2, opts.repos?.[1])] };
  const packageStates = Object.fromEntries(Object.entries(opts.states ?? {}).map(([id, state]) => [packageKey("P1", id), { state, planId: "P1", history: [] }]));
  const state: any = { repositories: { R1: { id: "R1", name: "api" }, R2: { id: "R2", name: "web" } }, initiatives: { I1: ini }, plans: { P1: plan }, packageStates, executions: Object.fromEntries((opts.executions ?? []).map((e) => [e.executionId, e])),
    batches: Object.fromEntries((opts.batches ?? []).map((b) => [b.id, b])), deliveries: Object.fromEntries((opts.deliveries ?? []).map((d) => [d.id, d])),
    deliveryGroups: Object.fromEntries((opts.groups ?? []).map((g) => [g.id, g])) };
  const deps: SummaryDeps = { state, readiness: () => (opts.ready ?? []).map((packageId) => ({ packageId, ready: true })), interactions: (id) => opts.interactions?.[id] ?? [] };
  return { ini, deps, summary: () => summarizeInitiative(ini, deps) };
};
const exec = (id: string, wpId: string, state: string, extra: object = {}) => ({ executionId: id, planId: "P1", workPackageId: wpId, attempt: 1, state, ...extra });

test("a task with no plan offers exactly one action: make a plan", () => {
  const s = make({ plan: false, status: "draft" }).summary();
  assert.equal(s.stage, "plan");
  assert.equal(s.nextAction?.endpoint, "/api/initiatives/I1/plan");
});

test("an unapproved plan waits for approval and says nothing will run", () => {
  const s = make({ approved: false }).summary();
  assert.equal(s.stage, "plan");
  assert.equal(s.nextAction?.endpoint, "/api/plans/P1/approve");
  assert.match(s.headline, /Nothing runs until you approve/);
  assert.deepEqual(s.attention.map((a) => a.kind), ["plan-approval"]);
});

test("an approved plan with ready steps offers to start them", () => {
  const s = make({ ready: ["WP-01"] }).summary();
  assert.equal(s.stage, "run");
  assert.equal(s.nextAction?.endpoint, "/api/plans/P1/dispatch-ready");
  assert.equal(s.attention.length, 0, "nothing is wrong, so nothing asks for attention");
});

test("running work has no primary button and reports plain labels", () => {
  const s = make({ states: { "WP-01": "Running" }, executions: [exec("E1", "WP-01", "Running")] }).summary();
  assert.equal(s.stage, "run");
  assert.equal(s.nextAction, null);
  assert.equal(s.packages[0].label, "Working");
  assert.equal(s.packages[1].label, "Waiting");
  assert.equal(s.progress.running, 1);
});

test("a live agent question or permission request is the first thing that needs you", () => {
  const { summary } = make({ states: { "WP-01": "Running" }, executions: [exec("E1", "WP-01", "Running")],
    interactions: { E1: [{ id: "q1", kind: "question", questions: [] }, { id: "a1", kind: "approval", tool: "command", reason: "run migrations" }] } });
  const s = summary();
  assert.deepEqual(s.attention.map((a) => a.kind), ["question", "approval"]);
  assert.match(s.attention[1].text, /run migrations/);
  // each request links to its own step, attempt and request, not just the Run tab
  assert.equal(s.attention[0].link, "#/work/I1/run?pkg=WP-01&ex=E1&interaction=q1");
  assert.equal(s.attention[1].link, "#/work/I1/run?pkg=WP-01&ex=E1&interaction=a1");
  assert.deepEqual([s.attention[0].executionId, s.attention[0].interactionId], ["E1", "q1"]);
});

test("a network block offers the recorded remedy as the one action", () => {
  const remedy = { kind: "network", network: "approved-registry", runnerId: "local-vm", plainText: "This machine can't enforce restricted access." };
  const s = make({ states: { "WP-01": "Blocked" }, executions: [exec("E1", "WP-01", "Failed", { blocked: { reasons: ["network"], remedy } })] }).summary();
  assert.equal(s.attention[0].kind, "blocked");
  assert.match(s.attention[0].text, /can't enforce/);
  assert.deepEqual(s.nextAction?.body, { planId: "P1", network: "approved-registry", runnerId: "local-vm" });
});

test("a failed step offers a retry only while attempts remain", () => {
  const failed = (attempts: number) => make({ states: { "WP-01": "Failed" }, executions: Array.from({ length: attempts }, (_, n) => exec(`E${n}`, "WP-01", "Failed", { attempt: n + 1, error: "tests failed\nmore" })) }).summary();
  const first = failed(1);
  assert.equal(first.nextAction?.label, "Try again");
  assert.equal(first.attention[0].kind, "failed");
  assert.match(first.attention[0].text, /tests failed/);
  assert.doesNotMatch(first.attention[0].text, /more/, "only the first line of an error is shown");
  const spent = failed(2);
  assert.equal(spent.nextAction, null);
  assert.match(spent.attention[0].text, /no attempts left/);
});

test("when every step is finished the stage is review and the action delivers", () => {
  const s = make({ states: { "WP-01": "IntegrationQueued", "WP-02": "IntegrationQueued" } }).summary();
  assert.equal(s.stage, "review");
  assert.equal(s.nextAction?.endpoint, "/api/integration/enqueue");
  assert.deepEqual(s.nextAction?.body, { initiativeId: "I1" });
  assert.deepEqual(s.attention.map((a) => a.kind), ["review"]);
});

test("finished steps are offered for delivery when later steps wait on delivered work", () => {
  const s = make({ states: { "WP-01": "IntegrationQueued" } }).summary();
  assert.equal(s.stage, "review");
  assert.equal(s.nextAction?.endpoint, "/api/integration/enqueue");
  assert.match(s.headline, /remaining steps can start/);
});

test("a step still failing keeps the task out of review", () => {
  const s = make({ states: { "WP-01": "IntegrationQueued", "WP-02": "Failed" }, executions: [exec("E2", "WP-02", "Failed", { error: "x" })] }).summary();
  assert.equal(s.stage, "run");
});

test("an integration in progress is the deliver stage; a conflict asks for attention", () => {
  const inProgress = make({ states: { "WP-01": "IntegrationQueued", "WP-02": "IntegrationQueued" }, batches: [{ id: "B1", initiativeId: "I1", state: "integrating", steps: [], createdAt: "2026-01-01" }] }).summary();
  assert.equal(inProgress.stage, "deliver");
  assert.equal(inProgress.nextAction, null);
  const conflict = make({ states: { "WP-01": "IntegrationQueued", "WP-02": "IntegrationQueued" }, batches: [{ id: "B1", initiativeId: "I1", state: "conflict", steps: [], createdAt: "2026-01-01" }] }).summary();
  assert.ok(conflict.attention.some((a) => a.kind === "conflict"));
});

test("delivered work is done and reports the delivery", () => {
  const s = make({ status: "delivered", states: { "WP-01": "Delivered", "WP-02": "Delivered" }, batches: [{ id: "B1", initiativeId: "I1", state: "published", steps: [], createdAt: "2026-01-01" }],
    deliveries: [{ id: "D1", batchId: "B1", outcome: "created", detail: "committed locally", ref: "devstudio/delivery/i1", createdAt: "2026-01-02" }] }).summary();
  assert.equal(s.stage, "done");
  assert.equal(s.nextAction, null);
  assert.equal(s.delivery?.ref, "devstudio/delivery/i1");
});

test("the attention inbox ranks questions and failures above routine approvals and skips finished work", () => {
  const waiting = make({ approved: false });
  assert.deepEqual(attentionList(waiting.deps).map((a) => a.kind), ["plan-approval"]);
  const done = make({ status: "delivered", states: { "WP-01": "Delivered", "WP-02": "Delivered" } });
  assert.deepEqual(attentionList(done.deps), []);
  const mixed = make({ states: { "WP-01": "Running" }, executions: [exec("E1", "WP-01", "Running")], interactions: { E1: [{ id: "q", kind: "question", questions: [] }] } });
  assert.equal(attentionList(mixed.deps)[0].kind, "question");
});

test("steps name their repository only when the task spans more than one", () => {
  assert.deepEqual(make({ repos: ["R1", "R1"] }).summary().packages.map((p) => p.repository), [undefined, undefined]);
  const across = make({ repos: ["R1", "R2"], ready: ["WP-01"] }).summary();
  assert.deepEqual(across.packages.map((p) => p.repository), ["api", "web"]);
  assert.equal(across.packages[1].label, "Waiting", "a step in another repository waits for its dependency like any other");
});

test("a step over several repositories names all of them", () => {
  const { ini, deps } = make({ repos: ["R1", "R2"] });
  const together = { metadata: { id: "WP-09" }, spec: { title: "Together", repositories: [{ id: "R1" }, { id: "R2" }], dependencies: [], execution: { maxAttempts: 1 } } };
  deps.state.plans.P1.packages.push(together as any);
  assert.equal(summarizeInitiative(ini, deps).packages.find((p) => p.id === "WP-09")?.repository, "api + web");
});

const queuedBoth = { "WP-01": "IntegrationQueued", "WP-02": "IntegrationQueued" };
const batch = (id: string, state: string, groupId = "G1") => ({ id, initiativeId: "I1", state, groupId, steps: [], createdAt: "2026-01-01" });
const group = (state: string, detail = "", extra: object = {}) => ({ id: "G1", initiativeId: "I1", batchIds: ["B1", "B2"], state, detail, createdAt: "2026-01-01", updatedAt: "2026-01-02", ...extra });

test("while several repositories are delivered together, the summary says so and offers no second delivery", () => {
  for (const state of ["preparing", "publishing"]) {
    const s = make({ repos: ["R1", "R2"], states: queuedBoth, batches: [batch("B1", "validated"), batch("B2", "integrating")], groups: [group(state)] }).summary();
    assert.equal(s.stage, "deliver");
    assert.equal(s.headline, "Delivering to 2 repositories together.");
    assert.equal(s.nextAction, null);
  }
  const between = make({ repos: ["R1", "R2"], states: { "WP-01": "Delivered", "WP-02": "IntegrationQueued" }, batches: [batch("B1", "published"), batch("B2", "validated")], groups: [group("publishing")] }).summary();
  assert.equal(between.headline, "Delivering to 2 repositories together.");
});

test("a group that failed to prepare says nothing was delivered, names the repository, and offers to try again", () => {
  const detail = "web: the final check on the combined changes did not pass (WP-02: exit 1).";
  const s = make({ repos: ["R1", "R2"], states: queuedBoth, batches: [batch("B1", "validated"), batch("B2", "failed")], groups: [group("failed", detail)] }).summary();
  const failed = s.attention.filter((a) => a.kind === "integration-failed");
  assert.equal(failed.length, 1, "one item, not one per batch");
  assert.equal(failed[0].text, `Nothing was delivered. ${detail}`);
  assert.equal(failed[0].link, "#/work/I1/deliver?group=G1");
  assert.equal(s.nextAction?.label, "Try delivering again");
  assert.equal(s.nextAction?.endpoint, "/api/integration/enqueue");
  assert.deepEqual(s.nextAction?.body, { initiativeId: "I1" });
  assert.match(s.headline, /Nothing was delivered/);
  assert.ok(attentionList(make({ repos: ["R1", "R2"], states: queuedBoth, batches: [batch("B1", "validated"), batch("B2", "failed")], groups: [group("failed", detail)] }).deps).some((a) => a.kind === "integration-failed"));
});

test("a rolled-back group says so plainly, and its undone delivery is not reported as delivered", () => {
  const detail = "web could not be delivered: HTTP 503. What had already been delivered was undone.";
  const s = make({ repos: ["R1", "R2"], states: queuedBoth, batches: [batch("B1", "rolled-back"), batch("B2", "validated")], groups: [group("rolled-back", detail)],
    deliveries: [{ id: "D1", batchId: "B1", outcome: "rolled-back", detail: "committed locally", ref: "devstudio/delivery/i1@abc", createdAt: "2026-01-03" }] }).summary();
  assert.equal(s.attention.find((a) => a.kind === "integration-failed")?.text, `Nothing was delivered. ${detail}`);
  assert.equal(s.nextAction?.label, "Try delivering again");
  assert.equal(s.delivery, undefined);
  assert.equal(s.stage, "deliver", "the person stays where the reason is shown");
});

test("a partly undone group says exactly what is left to clean up", () => {
  const detail = "web could not be delivered: HTTP 503. Some of it could not be undone and needs cleaning up by hand: api: the branch devstudio/delivery/i1 still has the delivered commit (locked).";
  const s = make({ repos: ["R1", "R2"], states: { "WP-01": "Delivered", "WP-02": "IntegrationQueued" }, batches: [batch("B1", "published"), batch("B2", "validated")], groups: [group("partial", detail)] }).summary();
  const text = s.attention.find((a) => a.kind === "partial-rollback")!.text; // wave2-B5: its own kind
  assert.match(text, /^Part of the delivery is still in place\. /);
  assert.match(text, /api: the branch devstudio\/delivery\/i1 still has the delivered commit/);
  assert.doesNotMatch(text, /^Nothing was delivered/);
  assert.equal(s.nextAction?.label, "Try delivering again");
});

test("a later successful group replaces an earlier failure", () => {
  const s = make({ status: "delivered", repos: ["R1", "R2"], states: { "WP-01": "Delivered", "WP-02": "Delivered" }, batches: [batch("B1", "published"), batch("B2", "published")],
    groups: [group("failed", "old failure", { id: "G0", updatedAt: "2026-01-01" }), group("published", "Delivered to 2 repositories together.")] }).summary();
  assert.equal(s.stage, "done");
  assert.deepEqual(s.attention, []);
});

// ── Calm baseline (B1): exact attention links and one delivery read model ──

test("attention links open the exact plan revision, failed attempt, and step to review", () => {
  const waiting = make({ approved: false });
  waiting.deps.state.plans.P1.revision = 3;
  const approval = summarizeInitiative(waiting.ini, waiting.deps).attention[0];
  assert.equal(approval.link, "#/work/I1/plan?plan=P1&revision=3");
  assert.deepEqual([approval.planId, approval.planRevision], ["P1", 3]);

  const failed = make({ states: { "WP-01": "Failed" }, executions: [exec("E1", "WP-01", "Failed", { attempt: 1 }), exec("E2", "WP-01", "Failed", { attempt: 2 })] }).summary();
  assert.equal(failed.attention[0].link, "#/work/I1/run?pkg=WP-01&ex=E2", "the latest attempt, not the first");

  const review = make({ states: { "WP-01": "IntegrationQueued" }, executions: [exec("E1", "WP-01", "Failed", { attempt: 1 }), exec("E2", "WP-01", "Succeeded", { attempt: 2 })] }).summary();
  assert.equal(review.attention.find((a) => a.kind === "review")?.link, "#/work/I1/review?pkg=WP-01&ex=E2", "the accepted attempt");

  const conflict = make({ states: queuedBoth, batches: [{ id: "B9", initiativeId: "I1", state: "conflict", steps: [], createdAt: "2026-01-01" }] }).summary();
  assert.equal(conflict.attention.find((a) => a.kind === "conflict")?.link, "#/work/I1/deliver?batch=B9");
});

test("a group still opening pull requests is not 'Delivered', even after every batch and step was delivered", () => {
  const delivered = { "WP-01": "Delivered", "WP-02": "Delivered" };
  const s = make({ status: "delivered", repos: ["R1", "R2"], states: delivered, batches: [batch("B1", "published"), batch("B2", "published")], groups: [group("publishing")] }).summary();
  assert.notEqual(s.stage, "done");
  assert.equal(s.headline, "Delivering to 2 repositories together.");
  const ungrouped = make({ status: "delivered", states: delivered, batches: [{ id: "B3", initiativeId: "I1", state: "integrating", steps: [], createdAt: "2026-01-01" }] }).summary();
  assert.equal(ungrouped.stage, "deliver", "a batch still combining keeps the task out of done");
  const finished = make({ status: "delivered", repos: ["R1", "R2"], states: delivered, batches: [batch("B1", "published"), batch("B2", "published")], groups: [group("published")] }).summary();
  assert.equal(finished.stage, "done");
});

test("the delivery view reads summary, group, batches and deliveries from one snapshot", () => {
  const delivered = { "WP-01": "Delivered", "WP-02": "Delivered" };
  const names: Record<string, string> = { B1: "api", B2: "web", B0: "api" };
  const at = (opts: Parameters<typeof make>[0]) => { const { ini, deps } = make(opts); return deliveryView(ini, { ...deps, repositoryName: (b) => names[b.id] }); };
  const busy = at({ status: "delivered", repos: ["R1", "R2"], states: delivered, groups: [group("publishing")],
    batches: [{ id: "B0", initiativeId: "I1", state: "published", steps: [], createdAt: "2025-12-31" }, batch("B1", "published"), batch("B2", "integrating")],
    deliveries: [{ id: "D0", batchId: "B0", outcome: "created", detail: "earlier", createdAt: "2025-12-31" }, { id: "D9", batchId: "OTHER", outcome: "created", detail: "x", createdAt: "2026-01-01" }] });
  assert.notEqual(busy.summary.stage, "done", "never Delivered beside a batch that is still combining");
  assert.deepEqual(busy.group?.batches.map((b) => [b.repository, b.state]), [["api", "published"], ["web", "integrating"]]);
  assert.deepEqual(busy.batches.map((b) => b.id), ["B0"], "batches outside the newest group are listed separately");
  assert.deepEqual(busy.deliveries.map((d) => d.id), ["D0"], "only this task's deliveries");
  const done = at({ status: "delivered", repos: ["R1", "R2"], states: delivered, groups: [group("published")], batches: [batch("B1", "published"), batch("B2", "published")] });
  assert.equal(done.summary.stage, "done");
  assert.ok(done.group?.batches.every((b) => b.state === "published"));
});
