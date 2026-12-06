import { DATA } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { API_VERSION, type ExecutionAttempt, type ExecutionPlan, type ToolInvocation, type WorkPackage } from "../packages/contracts/index.ts";
import { LeaseManager } from "../packages/execution-runtime/lease-manager.ts";
import { EventLedger } from "../packages/evidence-ledger/ledger.ts";
import { OperationalStore } from "../packages/persistence/store.ts";
import { approvedPlanDigest } from "../packages/planning-engine/supervisor.ts";
import { ciId, pullId } from "../packages/github-app/ci-model.ts";
import { StudioToolBroker, type ToolBinding } from "../packages/studio-tools/broker.ts";
import { connectionBlockers, type ToolConnector } from "../packages/studio-tools/handlers.ts";
import { compileToolManifest, toolGrant, TOOL_REGISTRY } from "../packages/studio-tools/registry.ts";
import { createToolConnectionService } from "../apps/control-plane/src/tool-connections.ts";
import { ScopeError } from "../apps/control-plane/src/scope.ts";

/**
 * wave3-B2: `ci.get_results`, a read-only tool backed by a managed connection over the GitHub App's sanitized CI evidence for
 * the attempt's own pull request and head, and Settings → Connections → Tool connections.
 */
const HEAD = "a".repeat(40);
const spec = (id: string): WorkPackage => ({
  apiVersion: API_VERSION, kind: "WorkPackage", metadata: { id, initiativeId: "task", revision: 1 },
  spec: { title: id, objective: "Fix CI", repositories: [{ id: "repo", baseline: "base" }], type: "repair",
    scope: { writable: ["src/**"], protected: [] }, dependencies: [], skills: [], capabilities: [], acceptance: ["tests_pass"],
    execution: { preferredHarness: "fixture", fallbackHarnesses: [], timeoutMinutes: 1, maxAttempts: 1 },
    delivery: { strategy: "independent-pr", approvalRequired: true } },
});

function setup(t: import("node:test").TestContext, verifyInstallation?: (connectionId: string, installationId: number, o: { by?: string }) => Promise<unknown>) {
  const dir = mkdtempSync(join(DATA, "connections-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new OperationalStore(dir);
  const ledger = new EventLedger(dir);
  const leases = new LeaseManager(store);
  const lease = leases.acquire({ resourceKey: "plan/A", workspaceId: "workspace", executionId: "attempt", environmentDigest: "env",
    environmentRevision: 1, runtimeId: "native-1", runnerId: "local" });
  const wp = spec("A");
  wp.spec.toolGrants = [toolGrant("ci.get_results")];
  const plan: ExecutionPlan = { id: "plan", approved: true, initiativeId: "task", revision: 1, createdAt: "", conflicts: [], planner: "test",
    solutionDesign: { components: [], contracts: [], decisions: [], summary: "" }, packages: [wp] };
  plan.approvedDigest = approvedPlanDigest(plan);
  const execution: ExecutionAttempt = { executionId: "attempt", leaseId: lease.leaseId, workspaceId: "workspace", state: "Running",
    planId: "plan", initiativeId: "task", workPackageId: "A", harness: "fixture", attempt: 2, startedAt: "", idempotencyKey: "-",
    integration: { id: "fixture.cli", requested: "auto", reason: "test" }, steering: [] };
  const at = new Date().toISOString();
  // a connected App, its installation, the bound repository, and the task's delivered draft with CI on its current head
  store.mutate(s => {
    s.plans.plan = plan;
    s.executions.attempt = execution;
    s.initiatives.task = { id: "task", title: "Fix CI", objective: "o", repositoryIds: ["repo"], createdAt: at, status: "executing", planId: "plan" } as any;
    s.githubApps.app = { id: "app", host: "github.com", apiBase: "https://api.github.com", appId: 1, slug: "acme-studio", keyGeneration: 1,
      state: "active", createdAt: at, createdBy: "admin", updatedAt: at };
    s.githubInstallations["app:7"] = { id: "app:7", connectionId: "app", installationId: 7, account: { login: "acme" }, permissions: { checks: "read", statuses: "read", pull_requests: "read" },
      missingPermissions: [], repositories: [{ id: 42, owner: "acme", name: "service" }, { id: 43, owner: "acme", name: "other" }], state: "active", verifiedAt: at };
    for (const [id, repositoryId, githubRepositoryId, name] of [["bind-service", "repo", 42, "service"], ["bind-other", "repo-other", 43, "other"]] as const) {
      s.repositoryBindings[id] = { id, studioWorkspaceId: "default", repositoryId, connectionId: "app", installationId: 7, host: "github.com",
        githubRepositoryId, owner: "acme", name, defaultBranch: "main", state: "bound", boundAt: at, boundBy: "admin", updatedAt: at };
    }
    s.batches.batch = { id: "batch", initiativeId: "task", changeSetIds: [], state: "published", steps: [], createdAt: at } as any;
    s.deliveries.d1 = { id: "d1", batchId: "batch", strategy: "pull-request", outcome: "created", detail: "draft", createdAt: at, idempotencyKey: "d1",
      ref: `devstudio/delivery/task@${HEAD}`, pullRequest: { owner: "acme", repository: "service", base: "main", number: 12, via: "app", bindingId: "bind-service", githubRepositoryId: 42 } } as any;
    s.githubPullRequests[pullId("github.com", 42, 12)] = { id: pullId("github.com", 42, 12), host: "github.com", githubRepositoryId: 42, number: 12, headSha: HEAD,
      state: "open", draft: true, describedAt: at, heads: [{ sha: HEAD, at }] };
    s.githubCi[ciId("github.com", 42, HEAD)] = { id: ciId("github.com", 42, HEAD), host: "github.com", githubRepositoryId: 42, headSha: HEAD, seen: {}, updatedAt: at, reviews: {},
      checks: { build: { key: "build", kind: "check-run", name: "build", producer: "github-actions", state: "failed", id: 1, suiteId: 1, describedAt: at,
        excerpt: "Error: expected 2 got 3; token=ghp_0123456789abcdefghijABCDEFGHIJ" } } };
  });
  const connections = createToolConnectionService({ store, ledger, verifyInstallation });
  const invocations: ToolInvocation[] = [];
  const binding: ToolBinding = { lease, leases, plan, execution, manifest: compileToolManifest(plan, "A", "attempt", "fixture.cli", "native"),
    artifacts: new ArtifactStore(dir), onInvocation: i => invocations.push(i), isActive: () => true,
    requests: { store, expand: () => ({ outcome: "refused" }) } };
  return { store, ledger, connections, binding, invocations };
}

function approve(connections: ReturnType<typeof setup>["connections"], resourceIds = ["bind-service"]) {
  const created = connections.create({ name: "CI results", provider: "github-app", sourceId: "app", resourceIds, tools: ["ci.get_results"] }, "admin");
  connections.chooseForProject("default", { connectionIds: [created.id] }, "admin");
  return created;
}

test("Settings → Connections approves a tool connection, shows its state, refreshes, revokes and lets projects choose it", async t => {
  // Refresh asks GitHub first: this stands in for the GitHub service, which updates the installation from GitHub's answer
  let onGitHub: "active" | "suspended" | "down" = "active";
  const asked: string[] = [];
  const { store, ledger, connections } = setup(t, async (connectionId, installationId, o) => {
    asked.push(`${connectionId}:${installationId}:${o.by}`);
    if (onGitHub === "down") throw new Error("could not read the installation from GitHub (HTTP 502)");
    store.mutate(s => { s.githubInstallations[`${connectionId}:${installationId}`].state = onGitHub as "active" | "suspended"; });
  });
  const view = approve(connections);
  assert.equal(view.origin, "https://github.com", "the origin comes from the App, never from input");
  assert.deepEqual(view.tools, [{ id: "ci.get_results", schemaDigest: TOOL_REGISTRY["ci.get_results"].schemaDigest }]);
  assert.equal(view.credential.state, "ready");
  assert.equal(view.probe!.ok, true);
  assert.deepEqual(connections.list()[0].projects, [{ id: "default", name: "Default project" }]);
  assert.deepEqual(connections.sources()[0].resources.map(r => r.repository), ["acme/service", "acme/other"]);
  for (const bad of [{ resourceIds: ["nope"] }, { tools: ["package.get_spec"] }, { sourceId: "missing" }, { name: "" }]) {
    assert.throws(() => connections.create({ name: "Other", provider: "github-app", sourceId: "app", resourceIds: ["bind-service"], tools: ["ci.get_results"], ...bad }, "admin"), ScopeError);
  }
  store.mutate(s => { s.repositoryBindings["bind-other"].studioWorkspaceId = "elsewhere"; });
  assert.throws(() => connections.create({ name: "Other", provider: "github-app", sourceId: "app", resourceIds: ["bind-other"], tools: ["ci.get_results"] }, "admin"), /another Studio workspace/);
  // refresh asks GitHub about the installation, once per installation, and follows its answer: suspended, then healthy again
  onGitHub = "suspended";
  const suspended = await connections.refresh(view.id, "admin");
  assert.deepEqual([suspended.state, suspended.credential.state, suspended.probe!.ok], ["suspended", "suspended", false]);
  assert.deepEqual(asked, ["app:7:admin"]);
  onGitHub = "active";
  const healthy = await connections.refresh(view.id, "admin");
  assert.deepEqual([healthy.state, healthy.probe!.ok], ["active", true]);
  assert.match(healthy.probe!.detail, /as GitHub reported them just now/);
  // GitHub down: the probe fails and says so; the state follows what Studio last knew
  onGitHub = "down";
  const down = await connections.refresh(view.id, "admin");
  assert.deepEqual([down.state, down.probe!.ok], ["active", false]);
  assert.match(down.probe!.detail, /^Could not ask GitHub \(acme\/service: could not read the installation from GitHub \(HTTP 502\)\)/);
  assert.equal(asked.length, 3);
  assert.throws(() => connections.revoke(view.id, { revision: 1 }, "admin"), /changed since you loaded it/);
  const revoked = connections.revoke(view.id, { revision: store.state.toolConnections[view.id].revision }, "admin");
  assert.deepEqual([revoked.state, revoked.credential.state], ["revoked", "revoked"]);
  await assert.rejects(connections.refresh(view.id, "admin"), /revoked/);
  assert.throws(() => connections.chooseForProject("default", { connectionIds: [view.id] }, "admin"), /revoked/);
  assert.deepEqual(ledger.query({}).map(e => e.eventType).filter(e => e.startsWith("tool.connection")),
    ["tool.connection.created", "tool.connection.refreshed", "tool.connection.refreshed", "tool.connection.refreshed", "tool.connection.revoked"]);
  assert.ok(!JSON.stringify(connections.list()).includes("PRIVATE KEY"));
});

test("ci.get_results serves the attempt's own pull request and head, sanitized, through the project's connection", t => {
  const { connections, binding, invocations } = setup(t);
  const { id } = approve(connections);
  const broker = new StudioToolBroker(binding);
  const result = broker.invoke("ci.get_results", {});
  assert.equal(result.isError, undefined, result.content[0].text);
  const out = result.structuredContent as any;
  assert.deepEqual([out.repository, out.pullRequest, out.headSha, out.state, out.failing], ["acme/service", 12, HEAD, "failing", ["build"]]);
  assert.deepEqual(out.connection, { id, origin: "https://github.com" });
  assert.match(out.checks[0].excerpt, /expected 2 got 3/);
  assert.ok(!JSON.stringify([out, invocations]).includes("ghp_0123456789"), "credentials in CI text never reach the agent");
  assert.ok(!broker.invoke("ci.get_results", { repository: "ACME/service", pullRequest: 12, headSha: HEAD }).isError, "naming its own resources is fine");
  assert.deepEqual(invocations.map(i => [i.outcome, i.connectionId]), [["succeeded", id], ["succeeded", id]]);
});

test("ci.get_results refuses resource substitution, revoked consent, schema drift, oversized results and downtime, recording each", t => {
  const cases: [string, (s: ReturnType<typeof setup>, connectionId: string) => unknown, RegExp, ToolInvocation["outcome"]][] = [
    ["another repository", () => ({ repository: "acme/other" }), /another repository/, "denied"],
    ["another pull request", () => ({ pullRequest: 13 }), /another pull request/, "denied"],
    ["another head", () => ({ headSha: "b".repeat(40) }), /another head/, "denied"],
    ["a suspended installation", s => { s.store.mutate(st => { st.githubInstallations["app:7"].state = "suspended"; }); }, /consent revoked/, "denied"],
    ["a disconnected App", s => { s.store.mutate(st => { st.githubApps.app.state = "revoked"; }); }, /consent revoked/, "denied"],
    ["a suspended connection", (s, id) => { s.store.mutate(st => { st.toolConnections[id].state = "suspended"; }); }, /consent revoked/, "denied"],
    ["a revoked connection", (s, id) => { s.connections.revoke(id, { revision: s.store.state.toolConnections[id].revision }, "admin"); }, /revoked/, "denied"],
    ["a repository outside the connection", (s, id) => { s.store.mutate(st => { st.toolConnections[id].resourceIds = ["bind-other"]; }); }, /not one the connection may read/, "denied"],
    ["an approved schema that drifted", (s, id) => { s.store.mutate(st => { st.toolConnections[id].tools[0].schemaDigest = "sha256:older"; }); }, /schema drift/, "denied"],
    ["upstream data that drifted", s => { s.store.mutate(st => { (st.githubCi[ciId("github.com", 42, HEAD)].checks.build as any).state = "exploded"; }); }, /schema drift/, "denied"],
    ["an oversized result", s => { s.store.mutate(st => { for (let i = 0; i < 40; i++) st.githubCi[ciId("github.com", 42, HEAD)].checks["c" + i] = { key: "c" + i, kind: "status", name: "check " + i,
      state: "failed", describedAt: "", excerpt: "x".repeat(1400) }; }); }, /exceeds size limit/, "denied"],
    ["no pull request yet", s => { s.store.mutate(st => { delete st.deliveries.d1; }); }, /no pull request yet/, "denied"],
    ["downtime", s => { s.binding.requests!.connectors = { "github-app": { read: () => { throw new Error("ECONNRESET"); } } satisfies ToolConnector }; }, /unavailable right now/, "failed"],
  ];
  for (const [name, change, reason, outcome] of cases) {
    const s = setup(t);
    const { id } = approve(s.connections);
    const selector = change(s, id);
    const result = new StudioToolBroker(s.binding).invoke("ci.get_results", selector && typeof selector === "object" ? selector : {});
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, reason, name);
    assert.equal(s.invocations.length, 1, name);
    assert.deepEqual([s.invocations[0].outcome, s.invocations[0].connectionId, s.invocations[0].outputBytes], [outcome, id, 0], name);
    assert.match(s.invocations[0].reason!, reason, name);
  }
});

test("a project without an approved connection gets no CI and a step that requires it blocks before its first turn", t => {
  const { store, connections, binding, invocations } = setup(t);
  const { plan, manifest } = binding;
  assert.match(connectionBlockers(store.state, plan, manifest)[0], /needs a connection approved for this workspace and chosen by the project/);
  assert.match(new StudioToolBroker(binding).invoke("ci.get_results", {}).content[0].text, /no approved connection/);
  assert.equal(invocations[0].outcome, "denied");
  approve(connections);
  assert.deepEqual(connectionBlockers(store.state, plan, manifest), []);
  // an optional grant never blocks
  plan.packages[0].spec.toolGrants = [{ ...toolGrant("ci.get_results"), required: false }];
  store.mutate(s => { s.projects.default.toolConnectionIds = []; });
  assert.deepEqual(connectionBlockers(store.state, plan, manifest), []);
});

// review fix: with several active connections, the one that may read the step's own repository serves it
test("with two connections for different repositories, ci.get_results reads through the one that covers the step's repository", t => {
  const { connections, binding, invocations } = setup(t);
  const other = connections.create({ name: "Other CI", provider: "github-app", sourceId: "app", resourceIds: ["bind-other"], tools: ["ci.get_results"] }, "admin");
  const service = connections.create({ name: "Service CI", provider: "github-app", sourceId: "app", resourceIds: ["bind-service"], tools: ["ci.get_results"] }, "admin");
  connections.chooseForProject("default", { connectionIds: [other.id, service.id] }, "admin");
  const result = new StudioToolBroker(binding).invoke("ci.get_results", {});
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.deepEqual((result.structuredContent as any).connection.id, service.id);
  assert.deepEqual(invocations.map(i => i.connectionId), [service.id]);
});
