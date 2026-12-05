import "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { packageKey } from "../packages/persistence/store.ts";
import { attentionList, summarizeInitiative, type SummaryDeps } from "../packages/workflow-runtime/summary.ts";

const wp = (id: string, deps: string[] = [], maxAttempts = 2, repo = "R1"): any => ({
  metadata: { id, initiativeId: "I1", revision: 1 },
  spec: { title: `Step ${id}`, repositories: [{ id: repo }], dependencies: deps.map((package_) => ({ package: package_, condition: "integrated" })), execution: { maxAttempts } },
});
const make = (opts: { repos?: [string, string]; approved?: boolean; states?: Record<string, string>; executions?: any[]; batches?: any[]; deliveries?: any[]; status?: string; plan?: boolean; interactions?: Record<string, any[]>; ready?: string[] } = {}) => {
  const ini: any = { id: "I1", title: "Add greeting", status: opts.status ?? "approved", planId: opts.plan === false ? undefined : "P1" };
  const plan: any = { id: "P1", initiativeId: "I1", approved: opts.approved ?? true, packages: [wp("WP-01", [], 2, opts.repos?.[0]), wp("WP-02", ["WP-01"], 2, opts.repos?.[1])] };
  const packageStates = Object.fromEntries(Object.entries(opts.states ?? {}).map(([id, state]) => [packageKey("P1", id), { state, planId: "P1", history: [] }]));
  const state: any = { repositories: { R1: { id: "R1", name: "api" }, R2: { id: "R2", name: "web" } }, initiatives: { I1: ini }, plans: { P1: plan }, packageStates, executions: Object.fromEntries((opts.executions ?? []).map((e) => [e.executionId, e])),
    batches: Object.fromEntries((opts.batches ?? []).map((b) => [b.id, b])), deliveries: Object.fromEntries((opts.deliveries ?? []).map((d) => [d.id, d])) };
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
  assert.equal(s.attention[0].link, "#/work/I1/run");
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
