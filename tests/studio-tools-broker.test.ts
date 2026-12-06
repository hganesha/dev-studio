import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DATA } from "./helpers.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { digestOf } from "../packages/common/canonical.ts";
import { API_VERSION, type ExecutionAttempt, type ExecutionPlan, type ToolInvocation, type WorkPackage } from "../packages/contracts/index.ts";
import { LeaseManager } from "../packages/execution-runtime/lease-manager.ts";
import { OperationalStore } from "../packages/persistence/store.ts";
import { approvedPlanDigest } from "../packages/planning-engine/supervisor.ts";
import { openStudioTools, StudioToolBroker, type ToolBinding } from "../packages/studio-tools/broker.ts";
import { compileToolManifest, toolGrant } from "../packages/studio-tools/registry.ts";

const both = [toolGrant("package.get_spec"), toolGrant("contract.get_schema")];
const spec = (id: string): WorkPackage => ({
  apiVersion: API_VERSION, kind: "WorkPackage", metadata: { id, initiativeId: "task", revision: 1 },
  spec: { title: id, objective: "Test a read", repositories: [], type: "implementation",
    scope: { writable: ["src/**"], protected: [] }, dependencies: [], skills: [], capabilities: [], acceptance: ["tests_pass"],
    execution: { preferredHarness: "fixture", fallbackHarnesses: [], timeoutMinutes: 1, maxAttempts: 1 },
    delivery: { strategy: "patch", approvalRequired: true } },
});

function setup(t: import("node:test").TestContext, grants: WorkPackage["spec"]["toolGrants"] = both) {
  const dir = mkdtempSync(join(DATA, "tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const artifacts = new ArtifactStore(dir);
  const store = new OperationalStore(dir);
  const leases = new LeaseManager(store);
  const base = { resourceKey: "plan/A", workspaceId: "workspace", executionId: "attempt", environmentDigest: "env",
    environmentRevision: 1, runtimeId: "native-1", runnerId: "local" };
  const lease = leases.acquire(base);
  const contract = "api/schema.json";
  const snapshot = { planId: "plan", revision: 1, contract, files: [{ path: contract, contents: '{"type":"string"}' }] };
  const digest = digestOf(snapshot);
  const ref = artifacts.putJson(snapshot).uri;
  const current = spec("A");
  current.spec.toolGrants = structuredClone(grants);
  current.spec.dependencies.push({ package: "B", condition: "contract.approved", contract });
  const plan: ExecutionPlan = { id: "plan", approved: true, initiativeId: "task", revision: 1, createdAt: "", conflicts: [], planner: "test",
    solutionDesign: { components: [], contracts: [contract], decisions: [], summary: "" }, packages: [current, spec("B"), spec("C")],
    contractApprovals: { [contract]: { by: "approver", at: "", digest, artifactRef: ref } } };
  plan.approvedDigest = approvedPlanDigest(plan);
  const execution: ExecutionAttempt = { executionId: "attempt", leaseId: lease.leaseId, workspaceId: "workspace", state: "Running",
    planId: "plan", initiativeId: "task", workPackageId: "A", harness: "fixture", attempt: 1, startedAt: "", idempotencyKey: "-",
    integration: { id: "fixture.cli", requested: "auto", reason: "test" }, steering: [],
    dependencyInputs: [{ package: "B", condition: "contract.approved", contract, digest, evidenceRef: ref }] };
  const invocations: ToolInvocation[] = [];
  const manifest = compileToolManifest(plan, "A", "attempt", "fixture.cli", "native");
  const binding: ToolBinding = { lease, leases, plan, execution, manifest, artifacts, onInvocation: i => invocations.push(i), isActive: () => true };
  return { binding, invocations, base, contract, store, dir };
}

test("manifest grants only approved schemas on qualified routes and freezes nested scope", t => {
  const { binding: { manifest, plan } } = setup(t);
  assert.equal(manifest.tools.length, 2);
  assert.deepEqual(manifest.packageIds, ["A", "B"]);
  assert.ok(Object.isFrozen(manifest.tools[0].inputSchema));
  assert.ok(Object.isFrozen(manifest.contracts[0]));
  assert.ok(Object.isFrozen(manifest.packageIds));
  assert.equal(compileToolManifest(plan, "A", "attempt", "fixture.cli", "native").digest, manifest.digest);
  for (const runtime of ["remote", "docker"] as const) {
    const blocked = compileToolManifest(plan, "A", "attempt", "fixture.cli", runtime);
    assert.equal(blocked.tools.length, 0);
    assert.match(blocked.blockedReasons.join(" "), /relay/);
  }
  delete plan.packages[0].spec.toolGrants;
  delete plan.approvedDigest;
  const legacy = compileToolManifest(plan, "A", "attempt", "fixture.cli", "native");
  assert.deepEqual(legacy.tools, []);
  assert.deepEqual(legacy.blockedReasons, []);
  plan.packages[0].spec.toolGrants = both;
  assert.match(compileToolManifest(plan, "A", "attempt", "fixture.cli", "native").blockedReasons.join(" "), /approved plan digest/);
  const optional = setup(t, [{ id: "future.tool", version: 1, required: false }]).binding.manifest;
  assert.deepEqual(optional.tools, []);
  assert.deepEqual(optional.blockedReasons, []);
});

test("the broker only reads pinned packages and approved contract snapshots, excluding free-form payloads from audit", t => {
  const { binding, invocations, contract } = setup(t);
  const broker = new StudioToolBroker(binding);
  const read = (id: string) => broker.invoke("package.get_spec", { packageId: id });
  for (const id of ["A", "B"]) {
    const result = read(id).structuredContent;
    assert.ok(result && "packageId" in result && result.packageId === id);
  }
  assert.equal(read("C").isError, true);
  assert.equal(broker.invoke("package.get_spec", { packageId: "A", executionId: "other" }).isError, true);
  assert.equal(broker.invoke("contract.get_schema", { contract }).isError, undefined);
  assert.equal(broker.invoke("contract.get_schema", { contract: "../secret" }).isError, true);
  binding.execution.dependencyInputs![0].digest = "replaced";
  assert.equal(broker.invoke("contract.get_schema", { contract }).isError, true);
  const sentinel = "sk-private-value-not-for-evidence";
  assert.equal(broker.invoke(sentinel, { access_token: sentinel }).isError, true);
  assert.equal(read(sentinel).isError, true);
  assert.equal(invocations.length, 9);
  assert.equal(new Set(invocations.map(i => i.id)).size, 9);
  assert.ok(invocations[0].outputBytes > 0 && invocations[0].inputBytes > 0);
  assert.ok(!JSON.stringify(invocations).includes(sentinel));
  assert.ok(invocations.slice(-2).every(i => i.outcome === "denied"));
});

test("revoking the plan, its approved contents or a dependent contract cuts off subsequent reads", t => {
  for (const change of ["revoked", "edited", "schema-revoked", "manifest-swap"]) {
    const { binding, invocations, contract } = setup(t);
    const broker = new StudioToolBroker(binding);
    assert.ok(!broker.invoke("contract.get_schema", { contract }).isError);
    if (change === "revoked") binding.plan.approved = false;
    if (change === "edited") binding.plan.packages[0].spec.toolGrants = [];
    if (change === "schema-revoked") delete binding.plan.contractApprovals![contract];
    if (change === "manifest-swap") binding.execution.tools = { manifestDigest: "changed", invocations: [], attached: [] };
    assert.ok(broker.invoke("contract.get_schema", { contract }).isError, change);
    assert.deepEqual(invocations.map(i => i.outcome), ["succeeded", "denied"]);
  }
});

test("pinned schema drift and over-limit or sensitive reads never deliver the raw result", t => {
  const wrong = setup(t, [{ ...toolGrant("package.get_spec"), schemaDigest: "not-current" }]).binding.manifest;
  assert.equal(wrong.tools.length, 0);
  assert.match(wrong.blockedReasons.join(" "), /schema mismatch/);
  for (const value of ["a".repeat(70_000), "private-app-value\nwith-quotes-\""]) {
    const { binding, invocations } = setup(t);
    binding.plan.packages[0].spec.objective = value;
    binding.plan.approvedDigest = approvedPlanDigest(binding.plan);
    binding.manifest = compileToolManifest(binding.plan, "A", "attempt", "fixture.cli", "native");
    binding.knownSecrets = () => [value];
    const result = new StudioToolBroker(binding).invoke("package.get_spec", {});
    assert.equal(result.isError, true);
    assert.ok(!JSON.stringify([result, invocations]).includes("private-app-value"));
    assert.equal(invocations[0].outcome, "denied");
    assert.equal(invocations[0].outputBytes, 0);
  }
});

test("an ungranted registered tool, cancelled attempt, stale fence, expired lease and released lease are denied and audited", t => {
  for (const condition of ["ungranted", "cancelled", "stale", "expired", "released", "forged", "revoked"]) {
    const { binding, invocations, base } = setup(t, [toolGrant("contract.get_schema")]);
    const broker = new StudioToolBroker(binding);
    if (condition === "cancelled") binding.execution.state = "Cancelled";
    if (condition === "stale") binding.leases.acquire({ ...base, executionId: "other", workspaceId: "other-workspace" });
    if (condition === "expired") binding.lease.expiresAt = "2020-01-01T00:00:00Z";
    if (condition === "released") binding.leases.release(binding.lease.leaseId);
    if (condition === "forged") binding.lease.fencingToken++;
    if (condition === "revoked") broker.close();
    assert.equal(broker.invoke(condition === "ungranted" ? "package.get_spec" : "contract.get_schema", {}).isError, true, condition);
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].outcome, "denied");
    assert.equal(invocations[0].outputBytes, 0);
  }
});

test("the real stdio server permits only its attempt's channel and refuses further reads after revocation", async t => {
  const { binding, invocations } = setup(t);
  const first = await openStudioTools(binding);
  t.after(() => first.close());
  const other = await openStudioTools(setup(t).binding);
  t.after(() => other.close());
  assert.equal(first.probe.ok, true);
  assert.equal(invocations.length, 0, "readiness does not fabricate observed tool use");
  const conf = JSON.parse(readFileSync(first.configPath, "utf8"));
  assert.deepEqual(conf, { mcpServers: { studio: first.config } });
  if (process.platform !== "win32") assert.equal(statSync(first.configPath).mode & 0o777, 0o600);
  const connect = async (env: Record<string, string>) => {
    const transport = new StdioClientTransport({ ...first.config, env });
    const client = new Client({ name: "test", version: "1" });
    t.after(() => transport.close());
    await client.connect(transport);
    return client;
  };
  const wrong = await connect({ ...first.config.env, DEVSTUDIO_TOOL_TICKET: other.config.env.DEVSTUDIO_TOOL_TICKET });
  await assert.rejects(wrong.listTools(), /channel unavailable/);
  const client = await connect(first.config.env);
  assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), ["contract.get_schema", "package.get_spec"]);
  assert.ok(!(await client.callTool({ name: "package.get_spec", arguments: {} })).isError);
  assert.ok(!(await client.callTool({ name: "contract.get_schema", arguments: {} })).isError);
  binding.execution.state = "Cancelled";
  assert.ok((await client.callTool({ name: "package.get_spec", arguments: {} })).isError);
  assert.deepEqual(invocations.map(i => i.outcome), ["succeeded", "succeeded", "denied"]);
  await first.close();
  assert.equal(existsSync(first.configPath), false);
  await assert.rejects(client.listTools(), /channel unavailable/);
});

test("a retry of the same package fences its live predecessor and cannot reuse its ticket", async t => {
  const { binding, base, invocations } = setup(t);
  const first = await openStudioTools(binding);
  t.after(() => first.close());
  const lease = binding.leases.acquire({ ...base, workspaceId: "retry-workspace", executionId: "retry", runtimeId: "native-2" });
  const retryCalls: ToolInvocation[] = [];
  const second = await openStudioTools({ ...binding, lease,
    execution: { ...binding.execution, attempt: 2, executionId: lease.executionId, leaseId: lease.leaseId, workspaceId: lease.workspaceId },
    manifest: compileToolManifest(binding.plan, "A", lease.executionId, "fixture.cli", "native"),
    onInvocation: invocation => retryCalls.push(invocation) });
  t.after(() => second.close());
  const connect = async (env: Record<string, string>) => {
    const client = new Client({ name: "retry", version: "1" });
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({ ...second.config, env }));
    return client;
  };
  const stale = await connect(first.config.env);
  assert.equal((await stale.callTool({ name: "package.get_spec", arguments: {} })).isError, true);
  const substituted = await connect({ ...second.config.env, DEVSTUDIO_TOOL_TICKET: first.config.env.DEVSTUDIO_TOOL_TICKET });
  await assert.rejects(substituted.listTools(), /channel unavailable/);
  const current = await connect(second.config.env);
  assert.ok(!(await current.callTool({ name: "package.get_spec", arguments: {} })).isError);
  assert.deepEqual(invocations.map(i => i.outcome), ["denied"]);
  assert.deepEqual(retryCalls.map(i => i.outcome), ["succeeded"]);
  await first.close();
  assert.equal((await current.listTools()).tools.length, 2);
});

test("controller restart interrupts the persisted attempt without reissuing its private native channel", { timeout: 60_000 }, async t => {
  const { binding, store, dir } = setup(t);
  store.mutate(s => {
    s.plans[binding.plan.id] = binding.plan;
    s.executions[binding.execution.executionId] = binding.execution;
  });
  const channel = await openStudioTools(binding, { runtime: "native", workspacePath: dir, runtimeId: binding.lease.runtimeId, env: {} });
  t.after(() => channel.close());
  const client = new Client({ name: "restart", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport(channel.config));
  assert.equal((await client.listTools()).tools.length, 2);
  const persisted = readFileSync(store.path, "utf8");
  assert.doesNotMatch(persisted, /ds-mcp-|broker\.sock|DEVSTUDIO_TOOL_/);
  await channel.close();
  const { createPlatform } = await import("../apps/control-plane/src/platform.ts");
  const recovered = await createPlatform({ dataDir: dir });
  assert.equal(recovered.store.state.executions[binding.execution.executionId].state, "Interrupted");
  assert.equal(recovered.store.state.leases[binding.lease.leaseId].status, "superseded");
  assert.equal(recovered.engine.activeCount(), 0);
  assert.equal(existsSync(channel.configPath), false);
  await assert.rejects(client.listTools(), /channel unavailable/);
});
