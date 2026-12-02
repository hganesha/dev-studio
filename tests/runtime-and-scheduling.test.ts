import "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { OperationalStore } from "../packages/persistence/store.ts";
import { LeaseManager } from "../packages/execution-runtime/lease-manager.ts";
import { detectScopeConflicts, evaluateReadiness, layerPlan } from "../packages/dependency-scheduler/scheduler.ts";
import { validateScope } from "../packages/verification-engine/verify.ts";
import { wpTransitionAllowed, assertEnv } from "../packages/workflow-runtime/state-machines.ts";
import { EventLedger } from "../packages/evidence-ledger/ledger.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { DATA } from "./helpers.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const wp = (id: string, writable: string[], prot: string[] = [], deps: any[] = []) => ({ apiVersion: "devstudio/v1", kind: "WorkPackage", metadata: { id, initiativeId: "I", revision: 1 }, spec: { title: id, type: "implementation", repositories: [], objective: "", dependencies: deps, scope: { writable, protected: prot }, skills: [], capabilities: [], acceptance: [], execution: { preferredHarness: "fixture", fallbackHarnesses: [], maxAttempts: 1, timeoutMinutes: 1 }, delivery: { strategy: "integration-queue", approvalRequired: true } } }) as any;

test("lease fencing rejects superseded holders (§22)", () => {
  const store = new OperationalStore(DATA);
  const lm = new LeaseManager(store);
  const base = { resourceKey: "wp:A", environmentDigest: "d", environmentRevision: 1, runnerId: "r", runtimeId: "rt", workspaceId: "ws" };
  const a = lm.acquire({ ...base, executionId: "E1" });
  const b = lm.acquire({ ...base, executionId: "E2" });
  assert.ok(b.fencingToken > a.fencingToken);
  assert.throws(() => lm.assertValid(a.leaseId, a.fencingToken), /superseded/);
  lm.assertValid(b.leaseId, b.fencingToken);
  assert.throws(() => lm.renew(b.leaseId, "E-other"), /identity mismatch/);
  const c = lm.acquire({ ...base, executionId: "E3", workspaceId: "ws2", resourceKey: "wp:B", ttlMs: -1 });
  assert.throws(() => lm.assertValid(c.leaseId, c.fencingToken), /expired/);
});

test("conflict-aware scheduling (§34): overlapping scopes cannot run concurrently", () => {
  const pk = [wp("A", ["src/**"]), wp("B", ["src/util/**"]), wp("C", ["docs/**"], [], [{ package: "A", condition: "integrated" }]), wp("D", ["db/**"], ["src/**"])];
  const conflicts = detectScopeConflicts(pk);
  assert.ok(conflicts.some((c) => c.kind === "path" && [c.a, c.b].sort().join() === "A,B"));
  assert.ok(conflicts.some((c) => c.kind === "protected"));
  const plan = { id: "P", initiativeId: "I", revision: 1, approved: true, createdAt: "", solutionDesign: { summary: "", components: [], decisions: [], contracts: [] }, packages: pk, planner: "t", conflicts };
  const r = Object.fromEntries(evaluateReadiness(plan, { A: "Running" }).map((x) => [x.packageId, x]));
  assert.equal(r.B.ready, false); assert.match(r.B.reasons.join(), /exclusive scope lock/);
  assert.equal(r.C.ready, false); assert.equal(r.D.ready, false);
  const r2 = Object.fromEntries(evaluateReadiness(plan, { A: "Integrated" }).map((x) => [x.packageId, x]));
  assert.equal(r2.C.ready, true); assert.equal(r2.B.ready, true);
  assert.deepEqual(layerPlan(pk), [["A", "B", "D"], ["C"]]);
  assert.throws(() => layerPlan([wp("X", [], [], [{ package: "Y", condition: "integrated" }]), wp("Y", [], [], [{ package: "X", condition: "integrated" }])]), /cycle/);
  const unapproved = evaluateReadiness({ ...plan, approved: false }, {});
  assert.ok(unapproved.every((x) => !x.ready));
});

test("scope validation flags protected and out-of-scope edits", () => {
  const w = wp("A", ["services/api/**"], ["shared/contracts/**"]);
  assert.equal(validateScope(w, ["services/api/x.java"]).passed, true);
  assert.equal(validateScope(w, ["shared/contracts/a.yaml"]).passed, false);
  assert.equal(validateScope(w, ["README.md"]).passed, false);
  assert.equal(validateScope(w, []).passed, false);
});

test("state machines enforce §30 lifecycles", () => {
  assert.ok(wpTransitionAllowed("Planned", "Ready"));
  assert.ok(!wpTransitionAllowed("Planned", "Integrated"));
  assert.ok(wpTransitionAllowed("Running", "Interrupted"));
  assert.ok(wpTransitionAllowed("Interrupted", "Provisioning"));
  assert.ok(!wpTransitionAllowed("Delivered", "Failed"));
  assert.throws(() => assertEnv("Requested", "Running"));
  assertEnv("Checkpointing", "Running");
});

test("event ledger is append-only and duplicate-safe; CAS detects corruption", () => {
  const l = new EventLedger(DATA);
  const e = l.emitEvent({ eventId: "EVT-FIXED", eventType: "runner.heartbeat", initiativeId: "-", payload: {} });
  l.emitEvent({ eventId: "EVT-FIXED", eventType: "runner.heartbeat", initiativeId: "-", payload: {} });
  assert.equal(l.query({ type: "runner.heartbeat" }).length, 1);
  assert.equal(new EventLedger(DATA).query({ type: "runner.heartbeat" })[0].eventId, e.eventId);
  const cas = new ArtifactStore(DATA);
  const ref = cas.put("hello");
  assert.equal(cas.get(ref.uri)!.toString(), "hello");
  const hex = ref.digest.slice(7);
  writeFileSync(join(cas.root, hex.slice(0, 2), hex), "tampered");
  assert.throws(() => cas.get(ref.uri), /corruption/);
});
