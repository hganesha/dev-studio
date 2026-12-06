import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { digestOf } from "../packages/common/canonical.ts";
import { checkedGit } from "../packages/common/fsutil.ts";
import { API_VERSION, type ExecutionAttempt, type ExecutionPlan, type ToolInvocation, type ToolRequestRecord, type WorkPackage } from "../packages/contracts/index.ts";
import { LeaseManager } from "../packages/execution-runtime/lease-manager.ts";
import { OperationalStore } from "../packages/persistence/store.ts";
import { approvedPlanDigest } from "../packages/planning-engine/supervisor.ts";
import { StudioToolBroker, type ToolBinding } from "../packages/studio-tools/broker.ts";
import { checkSchema, reconcileToolRequests, uncheckedKeywords, type ToolRequestServices } from "../packages/studio-tools/handlers.ts";
import { compileToolManifest, packageSchema, toolGrant, TOOL_REGISTRY } from "../packages/studio-tools/registry.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { summarizeInitiative } from "../packages/workflow-runtime/summary.ts";

/**
 * wave3-B2: request tools (docs/workchunk-w3b-merge-requests-planning.md "B2"). Each makes one typed record and nothing more,
 * journaled before it is handled and deduplicated by attempt, tool and idempotency key.
 */
const REQUESTS = ["package.report_blocker", "environment.request_expansion", "decision.record", "feedback.submit"] as const;
const grants = [...REQUESTS, "contract.validate" as const].map(id => toolGrant(id));
const spec = (id: string): WorkPackage => ({
  apiVersion: API_VERSION, kind: "WorkPackage", metadata: { id, initiativeId: "task", revision: 1 },
  spec: { title: id, objective: "Ask for things", repositories: [], type: "implementation",
    scope: { writable: ["src/**"], protected: [] }, dependencies: [], skills: [], capabilities: [], acceptance: ["tests_pass"],
    execution: { preferredHarness: "fixture", fallbackHarnesses: [], timeoutMinutes: 1, maxAttempts: 1 },
    delivery: { strategy: "patch", approvalRequired: true } },
});

function setup(t: import("node:test").TestContext, expand?: ToolRequestServices["expand"]) {
  const dir = mkdtempSync(join(DATA, "requests-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const artifacts = new ArtifactStore(dir);
  const store = new OperationalStore(dir);
  const leases = new LeaseManager(store);
  const lease = leases.acquire({ resourceKey: "plan/A", workspaceId: "workspace", executionId: "attempt", environmentDigest: "env",
    environmentRevision: 1, runtimeId: "native-1", runnerId: "local" });
  const contract = "api/schema.json";
  const snapshot = { planId: "plan", revision: 1, contract, files: [{ path: contract, contents: '{"type":"string","maxLength":5}' }] };
  const digest = digestOf(snapshot);
  const ref = artifacts.putJson(snapshot).uri;
  const current = spec("A");
  current.spec.toolGrants = grants;
  current.spec.dependencies.push({ package: "B", condition: "contract.approved", contract });
  const plan: ExecutionPlan = { id: "plan", approved: true, initiativeId: "task", revision: 1, createdAt: "", conflicts: [], planner: "test",
    solutionDesign: { components: [], contracts: [contract], decisions: [], summary: "" }, packages: [current, spec("B")],
    contractApprovals: { [contract]: { by: "approver", at: "", digest, artifactRef: ref } } };
  plan.approvedDigest = approvedPlanDigest(plan);
  const execution: ExecutionAttempt = { executionId: "attempt", leaseId: lease.leaseId, workspaceId: "workspace", state: "Running",
    planId: "plan", initiativeId: "task", workPackageId: "A", harness: "fixture", attempt: 1, startedAt: "", idempotencyKey: "-",
    integration: { id: "fixture.cli", requested: "auto", reason: "test" }, steering: [],
    dependencyInputs: [{ package: "B", condition: "contract.approved", contract, digest, evidenceRef: ref }] };
  const invocations: ToolInvocation[] = [];
  const expansions: string[] = [];
  const requests: ToolRequestServices = { store, expand: expand ?? (record => { expansions.push(record.id); return { outcome: "pending" }; }) };
  const binding: ToolBinding = { lease, leases, plan, execution, manifest: compileToolManifest(plan, "A", "attempt", "fixture.cli", "native"), artifacts,
    onInvocation: i => invocations.push(i), isActive: () => true, requests };
  return { binding, broker: new StudioToolBroker(binding), invocations, store, expansions, contract };
}
const records = (store: OperationalStore) => Object.values(store.state.toolRequests);

test("each request tool makes one typed record, redacted, with an audited outcome", t => {
  const { broker, invocations, store, expansions } = setup(t);
  const secret = "sk-live-0123456789abcdefghijklmnop";
  const calls: [string, Record<string, unknown>][] = [
    ["package.report_blocker", { summary: `The fixture database is missing; token: ${secret}`, detail: "tests need it", idempotencyKey: "blocker-1" }],
    ["environment.request_expansion", { capability: "runtime.python", reason: "a generator script needs Python", idempotencyKey: "python" }],
    ["decision.record", { title: "Keep the old parser", choice: "wrap it", alternatives: ["rewrite"], idempotencyKey: "d1" }],
    ["feedback.submit", { category: "brief", message: "The acceptance list is ambiguous", idempotencyKey: "f1" }],
  ];
  for (const [name, args] of calls) {
    const result = broker.invoke(name, args);
    assert.equal(result.isError, undefined, name);
    const out = result.structuredContent as any;
    assert.equal(out.outcome, name === "environment.request_expansion" ? "pending" : "accepted", name);
    assert.equal(out.record.journal, "handled");
    assert.deepEqual(checkSchema(TOOL_REGISTRY[name as keyof typeof TOOL_REGISTRY].outputSchema, out), [], "the result matches the advertised schema");
  }
  assert.equal(records(store).length, 4);
  assert.deepEqual(expansions.length, 1, "the expansion went to the environment policy once");
  const blocker = records(store).find(r => r.kind === "blocker")!;
  assert.equal(blocker.link, "#/work/task/run?pkg=A&ex=attempt");
  assert.ok(!JSON.stringify([records(store), invocations]).includes(secret), "agent text is redacted before the journal and the ledger");
  assert.equal(records(store).find(r => r.kind === "decision")!.decision!.status, "proposed", "a decision is a proposal, never an approval");
  assert.deepEqual(invocations.map(i => [i.tool, i.outcome, i.request?.outcome, i.idempotencyKey]), [
    ["package.report_blocker", "succeeded", "accepted", "blocker-1"], ["environment.request_expansion", "succeeded", "pending", "python"],
    ["decision.record", "succeeded", "accepted", "d1"], ["feedback.submit", "succeeded", "accepted", "f1"]]);
});

test("a repeated call with the same key returns the first outcome and makes no second record", t => {
  const { broker, invocations, store, expansions } = setup(t);
  const args = { capability: "runtime.python", reason: "needs Python", idempotencyKey: "same" };
  const first = broker.invoke("environment.request_expansion", args).structuredContent as any;
  // the response was lost; the agent sends it again, even with different words
  const again = broker.invoke("environment.request_expansion", { ...args, reason: "still needs Python" }).structuredContent as any;
  assert.equal(again.outcome, "duplicate");
  assert.equal(again.firstOutcome, "pending");
  assert.equal(again.requestId, first.requestId);
  assert.equal(records(store).length, 1);
  assert.equal(expansions.length, 1, "the expansion is never sent twice");
  // another tool or another key is another request
  broker.invoke("package.report_blocker", { summary: "stuck", idempotencyKey: "same" });
  broker.invoke("environment.request_expansion", { ...args, idempotencyKey: "other" });
  assert.equal(records(store).length, 3);
  assert.deepEqual(invocations.map(i => i.request?.outcome), ["pending", "duplicate", "accepted", "pending"]);
});

test("an outcome lost between the journal and its handling is reconciled, never replayed", t => {
  let calls = 0;
  const { broker, invocations, store } = setup(t, () => { calls++; throw new Error("controller stopped"); });
  const args = { capability: "runtime.python", reason: "needs Python", idempotencyKey: "k" };
  assert.equal(broker.invoke("environment.request_expansion", args).isError, true);
  assert.equal(invocations[0].outcome, "failed");
  assert.equal(records(store)[0].journal, "journaled", "the request was journaled before it was handled");
  const again = broker.invoke("environment.request_expansion", args).structuredContent as any;
  assert.equal(again.outcome, "duplicate");
  assert.equal(again.firstOutcome, "refused");
  assert.match(again.reason, /not sent again/);
  assert.equal(records(store)[0].journal, "reconciled");
  assert.equal(calls, 1, "reconciling does not hand the expansion to the policy again");
  assert.equal(records(store).length, 1);

  // a blocker left journaled (a crash before its outcome) settles as accepted on restart; an expansion an environment revision names, as applied
  const at = new Date().toISOString();
  const left = (id: string, kind: ToolRequestRecord["kind"], tool: ToolRequestRecord["tool"]): ToolRequestRecord => ({ id, kind, tool, executionId: "attempt",
    idempotencyKey: id, initiativeId: "task", planId: "plan", workPackageId: "A", journal: "journaled", summary: "s", at, link: "#",
    ...(kind === "expansion" && { expansion: { capability: "runtime.python" } }) });
  store.mutate(s => {
    s.toolRequests["TR-B"] = left("TR-B", "blocker", "package.report_blocker");
    s.toolRequests["TR-E"] = left("TR-E", "expansion", "environment.request_expansion");
    s.environments["env"] = { revisions: [{ revision: 2, digest: "d", reason: "expansion: runtime.python — needs Python (request TR-E)", at }] } as any;
  });
  const reopened = new OperationalStore(join(store.path, ".."));
  assert.equal(reconcileToolRequests(reopened).length, 2);
  assert.equal(reopened.state.toolRequests["TR-B"].outcome, "accepted");
  assert.deepEqual([reopened.state.toolRequests["TR-E"].outcome, reopened.state.toolRequests["TR-E"].expansion!.environmentRevision], ["accepted", 2]);
  assert.equal(reconcileToolRequests(reopened).length, 0, "reconciling twice changes nothing");
});

test("request tools refuse bad input, ungranted calls and keys that look like credentials, recording each", t => {
  const { broker, invocations, store, binding } = setup(t);
  const refused = [
    broker.invoke("package.report_blocker", { summary: "x" }),
    broker.invoke("package.report_blocker", { summary: "x".repeat(301), idempotencyKey: "k" }),
    broker.invoke("package.report_blocker", { summary: "x", idempotencyKey: "k", extra: 1 }),
    broker.invoke("environment.request_expansion", { capability: "Runtime Python!", reason: "r", idempotencyKey: "k" }),
    broker.invoke("feedback.submit", { category: "praise", message: "m", idempotencyKey: "k" }),
    broker.invoke("decision.record", { title: "t", choice: "c", idempotencyKey: "ghp_0123456789abcdefghijABCDEFGHIJ" }),
  ];
  assert.ok(refused.every(r => r.isError));
  assert.ok(invocations.every(i => i.outcome === "denied" && i.reason));
  assert.equal(records(store).length, 0);
  // without the controller's services a request cannot be made
  delete binding.requests;
  assert.match(new StudioToolBroker(binding).invoke("feedback.submit", { category: "brief", message: "m", idempotencyKey: "k" }).content[0].text, /not available/);
  // an approved plan that did not grant them has no request tools
  binding.plan.packages[0].spec.toolGrants = [toolGrant("package.get_spec")];
  binding.plan.approvedDigest = approvedPlanDigest(binding.plan);
  binding.manifest = compileToolManifest(binding.plan, "A", "attempt", "fixture.cli", "native");
  binding.requests = { store, expand: () => ({ outcome: "pending" }) };
  assert.match(new StudioToolBroker(binding).invoke("package.report_blocker", { summary: "x", idempotencyKey: "k" }).content[0].text, /not granted/);
  delete binding.plan.packages[0].spec.toolGrants;
  assert.deepEqual(compileToolManifest(binding.plan, "A", "attempt", "fixture.cli", "native").tools, [], "old plans get no new tools");
});

test("contract.validate checks a value against an approved schema only, with bounded input", t => {
  const { broker, invocations, contract } = setup(t);
  const check = (args: unknown) => broker.invoke("contract.validate", args);
  const own = { packageId: "A", revision: 1, title: "t", objective: "o", type: "implementation", output: "change",
    scope: { writable: [], protected: [] }, acceptance: [], dependencies: [] };
  assert.deepEqual(checkSchema(packageSchema, own), []);
  assert.deepEqual((check({ value: own }).structuredContent as any).valid, true);
  const wrong = check({ value: { ...own, revision: "one", extra: true } }).structuredContent as any;
  assert.equal(wrong.valid, false);
  assert.deepEqual(wrong.errors.map((e: any) => e.path), ["$.revision", "$"]);
  assert.equal((check({ contract, value: "short" }).structuredContent as any).valid, true);
  assert.equal((check({ contract, value: "too long" }).structuredContent as any).valid, false);
  assert.equal(check({ contract: "../other.json", value: 1 }).isError, true, "only approved contracts");
  assert.equal(check({ value: "x".repeat(9000) }).isError, true, "input is bounded");
  assert.equal(check({}).isError, true);
  assert.deepEqual(invocations.map(i => i.outcome), ["succeeded", "succeeded", "succeeded", "succeeded", "denied", "denied", "denied"]);
  assert.ok(invocations.every(i => i.request === undefined), "a pure check makes no request record");
  // a schema with keywords Studio does not check is refused, never reported as passed
  assert.deepEqual([...uncheckedKeywords({ type: "object", properties: { a: { $ref: "#/x" } }, items: [{}] })].sort(), ["$ref", "items (as a list)"]);
});

test("an expansion that needs a plan change, and a blocker, are attention on the step's latest unfinished attempt only", t => {
  const { store, broker } = setup(t, () => ({ outcome: "pending", resolution: "plan-change", reason: "A pull runner cannot change a running environment." }));
  broker.invoke("environment.request_expansion", { capability: "runtime.python", reason: "needs Python", idempotencyKey: "k" });
  broker.invoke("package.report_blocker", { summary: "The seed data is missing", idempotencyKey: "k" });
  const [expansion] = records(store);
  assert.deepEqual([expansion.outcome, expansion.expansion!.resolution], ["pending", "plan-change"]);
  const at = new Date().toISOString();
  const plan = { id: "plan", approved: true, initiativeId: "task", revision: 1, packages: [spec("A")] } as unknown as ExecutionPlan;
  store.mutate(s => {
    s.initiatives.task = { id: "task", title: "Ask", objective: "o", repositoryIds: [], createdAt: at, status: "executing", planId: "plan" };
    s.plans.plan = plan;
    s.executions.attempt = { executionId: "attempt", planId: "plan", initiativeId: "task", workPackageId: "A", attempt: 1, state: "Running" } as ExecutionAttempt;
    s.packageStates[JSON.stringify(["plan", "A"])] = { state: "Running", planId: "plan", history: [] };
  });
  const attention = () => summarizeInitiative(store.state.initiatives.task, { state: store.state, readiness: () => [], interactions: () => [] }).attention
    .filter(a => a.kind === "blocked").map(a => a.text);
  assert.deepEqual(attention(), ["A: the agent asked for runtime.python, which needs a new plan revision and a new attempt",
    "A: the agent reported a blocker: The seed data is missing"]);
  // a newer attempt clears them: they belong to the attempt that asked
  store.mutate(s => { s.executions.next = { ...s.executions.attempt, executionId: "next", attempt: 2 }; });
  assert.deepEqual(attention(), []);
});

// ───────── fixture runs: the real stdio server, broker and engine ─────────

/**
 * The fixture agent calls every advertised tool with `{}` (adapters/harness-fixture/agent.mjs, chunk A's). Until it can send
 * per-tool arguments, this stands in for those arguments on the controller side; everything else is the real path.
 */
function fixtureArguments(t: import("node:test").TestContext, args: Record<string, Record<string, unknown>>) {
  const original = StudioToolBroker.prototype.invoke;
  StudioToolBroker.prototype.invoke = function (name: unknown, input: unknown) {
    const empty = !!input && typeof input === "object" && !Object.keys(input).length;
    return original.call(this, name, empty && typeof name === "string" && args[name] ? args[name] : input);
  };
  t.after(() => { StudioToolBroker.prototype.invoke = original; });
}

let platformPromise: ReturnType<typeof createPlatform> | undefined;
async function fixtureTask(name: string, fixture: NonNullable<WorkPackage["spec"]["execution"]["fixture"]>) {
  const studio = await (platformPromise ??= createPlatform({ dataDir: DATA, reconcile: false }));
  const source = join(DATA, name + "-source");
  mkdirSync(source);
  await checkedGit(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "README.md"), "# baseline\n");
  await checkedGit(source, "add", "-A");
  await checkedGit(source, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "baseline");
  const repo = await studio.registerRepository(source);
  const initiative = await studio.createInitiative("Add notes", "Write notes.txt", [repo.id], "feature", { test: "test -f notes.txt" });
  const plan = await studio.planInitiative(initiative.id);
  const wp = plan.packages[0];
  wp.spec.toolGrants = grants;
  wp.spec.scope = { writable: ["notes.txt"], protected: [] };
  wp.spec.execution.maxAttempts = 1;
  wp.spec.execution.fixture = { edits: [{ path: "notes.txt", content: "ok\n" }], ...fixture };
  studio.approvePlan(plan.id);
  const ex = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture", runnerId: studio.local.runnerId });
  const summary = () => summarizeInitiative(studio.store.state.initiatives[initiative.id],
    { state: studio.store.state, readiness: id => studio.engine.readiness(id), interactions: () => [] });
  return { studio, ex, plan, wp, summary };
}
const ARGS = {
  "package.report_blocker": { summary: "The seed data is missing", idempotencyKey: "blocker" },
  "environment.request_expansion": { capability: "runtime.python", reason: "a generator needs Python", idempotencyKey: "python" },
  "decision.record": { title: "Notes format", choice: "plain text", idempotencyKey: "decision" },
  "feedback.submit": { category: "tools", message: "contract.validate was useful", idempotencyKey: "feedback" },
  "contract.validate": { value: { packageId: "x" } },
};

test("a fixture run calls each request tool: records, attention links and audited outcomes", { timeout: 120_000 }, async t => {
  fixtureArguments(t, ARGS);
  const { studio, ex, summary } = await fixtureTask("requests", { stepDelayMs: 5, hangSeconds: 30 });
  await waitFor(() => Object.values(studio.store.state.toolRequests).filter(r => r.executionId === ex.executionId).length === 4, 60_000, 50);
  assert.equal(ex.state, "Running", ex.error);
  const mine = Object.values(studio.store.state.toolRequests).filter(r => r.executionId === ex.executionId);
  assert.deepEqual(mine.map(r => r.kind).sort(), ["blocker", "decision", "expansion", "feedback"]);
  await waitFor(() => ex.tools!.invocations.length === 5, 10_000, 50);
  assert.deepEqual(ex.tools!.invocations.map(i => [i.tool, i.outcome]).sort(), [["contract.validate", "succeeded"], ["decision.record", "succeeded"],
    ["environment.request_expansion", "succeeded"], ["feedback.submit", "succeeded"], ["package.report_blocker", "succeeded"]]);
  const ledger = studio.ledger.query({ executionId: ex.executionId }).filter(e => e.eventType === "agent.tool.completed" && (e.payload as any).request);
  assert.equal(ledger.length, 4, "each request outcome is in the audit ledger");
  const blocked = summary().attention.find(a => a.kind === "blocked" && a.executionId === ex.executionId);
  assert.ok(blocked, "the blocker raises a blocked attention item on the attempt");
  assert.match(blocked!.text, /reported a blocker: The seed data is missing/);
  assert.equal(blocked!.link, `#/work/${ex.initiativeId}/run?pkg=${ex.workPackageId}&ex=${ex.executionId}`);
  assert.equal(mine.find(r => r.kind === "decision")!.decision!.status, "proposed");
  await studio.engine.cancel(ex.executionId);
  await waitFor(() => ex.state === "Cancelled", 30_000, 50);
});

test("an expansion request gives the native environment revision 2 and the run continues", { timeout: 120_000 }, async t => {
  fixtureArguments(t, ARGS);
  const { studio, ex } = await fixtureTask("expansion", { stepDelayMs: 1500 });
  await waitFor(() => ["Succeeded", "Failed", "Cancelled"].includes(ex.state), 100_000, 50);
  assert.equal(ex.state, "Succeeded", ex.error);
  const request = Object.values(studio.store.state.toolRequests).find(r => r.executionId === ex.executionId && r.kind === "expansion")!;
  const env = studio.store.state.environments[ex.environmentId!];
  assert.equal(request.outcome, "accepted", request.reason);
  assert.equal(request.expansion!.resolution, "applied");
  assert.equal(request.expansion!.environmentRevision, 2);
  assert.equal(env.revision, 2);
  assert.match(env.revisions.at(-1)!.reason, new RegExp(`runtime.python.*${request.id}`));
});

// review fix: an expansion handed to the policy whose result never came back (Studio stopped while it ran) is settled on restart
test("an expansion left pending by a crash mid-policy is settled on restart from the environment revisions", t => {
  const { store } = setup(t, () => ({ pending: true }) as any);
  const at = new Date().toISOString();
  const pending = (id: string): ToolRequestRecord => ({ id, kind: "expansion", tool: "environment.request_expansion", executionId: "attempt", idempotencyKey: id,
    initiativeId: "task", planId: "plan", workPackageId: "A", journal: "handled", outcome: "pending", summary: "s", at, link: "#", expansion: { capability: "runtime.python" } });
  store.mutate(s => {
    s.toolRequests["TR-APPLIED"] = pending("TR-APPLIED");
    s.toolRequests["TR-LOST"] = pending("TR-LOST");
    s.toolRequests["TR-PLAN"] = { ...pending("TR-PLAN"), expansion: { capability: "runtime.python", resolution: "plan-change" } };
    s.environments["env2"] = { revisions: [{ revision: 2, digest: "d", reason: "expansion: runtime.python (request TR-APPLIED)", at }] } as any;
  });
  const reopened = new OperationalStore(join(store.path, ".."));
  assert.equal(reconcileToolRequests(reopened).length, 2, "the plan-change request stays pending: it waits on a person, not on Studio");
  assert.deepEqual([reopened.state.toolRequests["TR-APPLIED"].outcome, reopened.state.toolRequests["TR-APPLIED"].expansion!.environmentRevision], ["accepted", 2]);
  assert.equal(reopened.state.toolRequests["TR-LOST"].outcome, "refused");
  assert.equal(reopened.state.toolRequests["TR-PLAN"].outcome, "pending");
});
