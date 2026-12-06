import { DATA } from "./helpers.ts";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import Fastify from "fastify";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { installAccess, loadAccessConfig, parseCredentials } from "../apps/control-plane/src/access.ts";

const token = (name: string) => createHash("sha256").update(`synthetic ${name}`).digest("hex");
const bearer = (name: string) => ({ authorization: `Bearer ${token(name)}` });
const identities = [
  ...["viewer", "operator", "approver", "admin"].map(role => ({ id: role, role, token: token(role) })),
  { id: "daemon", role: "runner", runnerId: "runner-one", token: token("daemon") },
];

test("shared control plane authenticates all routes and attributes protected mutations", async () => {
  assert.throws(() => loadAccessConfig("0.0.0.0", {}), /requires DEVSTUDIO_AUTH_FILE/);
  assert.equal(loadAccessConfig("127.0.0.1", {}), undefined);
  const p = await createPlatform({ dataDir: DATA });
  const repos = await p.bootstrapFixtures();
  const ini = await p.createInitiative("Approve plan", "Demo", [repos[0].id], "demo");
  const plan = await p.planInitiative(ini.id);
  const app = Fastify();
  const records: { actor: string; status: number }[] = [];
  installAccess(app, parseCredentials(identities, "https://studio.test"), entry => records.push({ actor: entry.identity.id, status: entry.status }));
  await registerRoutes(app, p);
  try {
    const overview = "/api/overview", approve = `/api/plans/${plan.id}/approve`;
    assert.equal((await app.inject(overview)).statusCode, 401);
    assert.equal((await app.inject({ url: "/api/events/stream" })).statusCode, 401);
    const basic = Buffer.from(`viewer:${token("viewer")}`).toString("base64");
    assert.equal((await app.inject({ url: overview, headers: { authorization: `Basic ${basic}` } })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: "/api/capacity/estimate", headers: bearer("viewer"), payload: { concurrency: 1 } })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: approve, headers: bearer("operator"), payload: { by: "spoofed" } })).statusCode, 403);
    assert.equal(plan.approved, false);
    assert.equal((await app.inject({ method: "POST", url: approve, headers: { ...bearer("approver"), origin: "https://other.test" }, payload: {} })).statusCode, 403);
    assert.equal((await app.inject({ method: "POST", url: approve, headers: bearer("approver"), payload: { by: "spoofed" } })).statusCode, 200);
    assert.equal(plan.approvedBy, "approver");
    assert.ok(records.some(record => record.actor === "approver" && record.status === 200));
    assert.equal((await app.inject({ method: "POST", url: "/api/repositories/register", headers: bearer("operator"), payload: { path: DATA } })).statusCode, 403);
    assert.equal((await app.inject({ url: overview, headers: bearer("daemon") })).statusCode, 403);
    const reg = {
      runnerId: "runner-one", platform: { os: "linux", architecture: "amd64" }, runtimes: ["docker"],
      capacity: { cpu: 1, memoryGB: 1, diskGB: 1 }, installedComponents: [], cachedImages: [],
      hardwareCapabilities: [], securityProfiles: ["standard"], networkProfiles: ["restricted"],
    };
    const send = (payload: unknown) => app.inject({ method: "POST", url: "/api/runners/register", headers: bearer("daemon"), payload: payload as any });
    assert.equal((await send({ ...reg, runnerId: "runner-two" })).statusCode, 403);
    assert.equal((await send({ ...reg, poolId: "local" })).statusCode, 400);
    assert.equal((await send({ ...reg, capacity: null })).statusCode, 400);
    assert.equal((await send(reg)).statusCode, 200);
    const beat = (id: string) => app.inject({ method: "POST", url: `/api/runners/${id}/heartbeat`, headers: bearer("daemon"), payload: {} });
    assert.equal((await beat("runner-two")).statusCode, 403);
    assert.equal((await beat("runner-one")).statusCode, 200);
  } finally {
    await app.close();
  }
});

test("Studio workspace checks: a viewer cannot operate, and another workspace cannot read an artifact or stream by ID", async () => {
  const p = await createPlatform({ dataDir: join(DATA, "scoped"), reconcile: false });
  const [repo] = await p.bootstrapFixtures(["node-service"]);
  p.scope.createWorkspace({ id: "other", name: "Other team" }, "admin");
  p.scope.createProject({ id: "elsewhere", name: "Elsewhere", studioWorkspaceId: "other" }, "admin");
  const ini = await p.createInitiative("Scoped task", "Demo", [repo.id], "demo");
  const plan = await p.planInitiative(ini.id);
  // an attempt with stored evidence, as a finished run leaves it
  const evidence = p.artifacts.putJson({ summary: "evidence of the default workspace" });
  const executionId = "EXEC-scoped";
  p.store.mutate(s => { s.executions[executionId] = { executionId, attempt: 1, workPackageId: plan.packages[0].metadata.id, planId: plan.id, initiativeId: ini.id,
    harness: "fixture", state: "Succeeded", idempotencyKey: "scoped", startedAt: new Date().toISOString(), steering: [], evidenceRef: evidence.uri } as any; });
  p.ledger.emitEvent({ eventType: "agent.execution.completed", initiativeId: ini.id, executionId, payload: {}, artifactRefs: [evidence.uri] });
  const profileHex = p.ledger.query({ type: "repository.dependencies.discovered" }).find(e => (e.payload as any).repositoryId === repo.id)!.artifactRefs[0].replace(/^.*\//, "");
  const evidenceHex = evidence.uri.replace(/^.*\//, "");

  const scoped = [...identities, { id: "outsider", role: "approver", workspaces: ["other"], token: token("outsider") },
    { id: "elsewhere-viewer", role: "viewer", workspaces: ["*"], projects: ["elsewhere"], token: token("elsewhere-viewer") }];
  assert.throws(() => parseCredentials([{ id: "bad", role: "viewer", workspaces: [], token: token("bad") }]), /invalid/);
  const app = Fastify();
  installAccess(app, parseCredentials(scoped, "https://studio.test"));
  await registerRoutes(app, p);
  const as = (who: string, url: string, method: "GET" | "POST" | "PUT" = "GET", payload?: object) =>
    app.inject({ method, url, headers: bearer(who), ...(payload && { payload }) });
  try {
    // the default workspace's viewer reads everything in it, and operates nothing
    assert.equal((await as("viewer", `/api/artifacts/${evidenceHex}`)).statusCode, 200);
    assert.equal((await as("viewer", `/api/executions/${executionId}`)).statusCode, 200);
    assert.deepEqual((await as("viewer", "/api/initiatives")).json().map((i: any) => i.id), [ini.id]);
    for (const [method, url, payload] of [
      ["POST", `/api/packages/${plan.packages[0].metadata.id}/dispatch`, { planId: plan.id }], ["POST", `/api/plans/${plan.id}/approve`, {}],
      ["POST", "/api/initiatives", { title: "x", objective: "x", repositoryIds: [repo.id] }], ["POST", `/api/executions/${executionId}/cancel`, {}],
      ["POST", "/api/projects", { name: "Mine" }], ["PUT", "/api/scopes/project/default/settings", { revision: 0, set: { decompose: true } }],
      ["PUT", "/api/projects/default", { revision: 1, name: "Renamed" }],
    ] as const) assert.equal((await as("viewer", url, method, payload)).statusCode, 403, `viewer ${method} ${url}`);

    // another workspace: direct navigation, artifacts, streams and usage lookups by ID answer as if nothing were there
    for (const url of [`/api/artifacts/${evidenceHex}`, `/api/artifacts/${profileHex}`, `/api/executions/${executionId}/events`, `/api/executions/${executionId}`,
      `/api/executions/${executionId}/preview`, `/api/initiatives/${ini.id}/summary`, `/api/initiatives/${ini.id}/plan-revisions`, `/api/plans/${plan.id}`,
      `/api/plans/${plan.id}/planner-prompt`, `/api/repositories/${repo.id}/profile`, `/api/effective-settings?initiativeId=${ini.id}`, "/api/projects/default"]) {
      const res = await as("outsider", url);
      assert.equal(res.statusCode, 404, `outsider GET ${url}`);
      assert.doesNotMatch(res.body, /evidence of the default workspace|Scoped task/);
    }
    assert.equal((await as("outsider", `/api/plans/${plan.id}/approve`, "POST", {})).statusCode, 404, "an approver elsewhere cannot approve here");
    assert.equal(plan.approved, false);
    assert.equal((await as("outsider", "/api/initiatives", "POST", { title: "x", objective: "x", repositoryIds: [repo.id], workflow: "demo" })).statusCode, 404);
    // list filters
    for (const url of ["/api/initiatives", "/api/summaries", "/api/attention", "/api/executions", "/api/repositories", "/api/integration/batches", "/api/deliveries"]) {
      assert.deepEqual((await as("outsider", url)).json(), [], `outsider list ${url}`);
    }
    assert.deepEqual((await as("outsider", "/api/projects")).json().map((x: any) => x.id), ["elsewhere"]);
    assert.deepEqual((await as("outsider", "/api/studio-workspaces")).json().map((x: any) => x.id), ["other"]);
    assert.ok(!(await as("outsider", "/api/events?limit=0")).json().events.some((e: any) => e.initiativeId === ini.id || e.executionId === executionId));
    assert.ok((await as("viewer", "/api/events?limit=0")).json().events.some((e: any) => e.executionId === executionId));
    p.store.mutate(s => { s.executions[executionId].promptRefs = [{ id: "dispatch.task-brief", revision: 0, digest: "x" }]; });
    assert.deepEqual((await as("outsider", "/api/prompts/dispatch.task-brief/usage")).json().usage, {});
    assert.deepEqual((await as("viewer", "/api/prompts/dispatch.task-brief/usage")).json().usage["0"].executions, [executionId]);
    // the live event stream drops what the identity cannot see
    const outsider = { id: "outsider", role: "approver" as const, workspaces: ["other"] };
    const event = p.ledger.query({ executionId }).at(-1)!;
    assert.equal(p.scope.eventVisible(outsider)(event), false);
    assert.equal(p.scope.eventVisible({ id: "viewer", role: "viewer" })(event), true);
    assert.equal(p.scope.eventVisible(outsider)(p.ledger.query({ type: "runner.registered" })[0]), true, "installation events are shared");
    // a project-limited identity sees only its project, even with every workspace
    assert.deepEqual((await as("elsewhere-viewer", "/api/initiatives")).json(), []);
    assert.equal((await as("elsewhere-viewer", `/api/artifacts/${evidenceHex}`)).statusCode, 404);
    // an admin sees both workspaces
    assert.deepEqual((await as("admin", "/api/projects")).json().map((x: any) => x.id).sort(), ["default", "elsewhere"]);
  } finally {
    await app.close();
  }
});

test("a task created without a project lands in a project its creator can see", async () => {
  const p = await createPlatform({ dataDir: join(DATA, "scoped-create"), reconcile: false });
  const [repo] = await p.bootstrapFixtures(["node-service"]);
  // the repository sits in the default project (as after migration) and in team A's project
  p.scope.createWorkspace({ id: "team-a", name: "Team A" }, "admin");
  p.scope.createProject({ id: "pa", name: "Team A project", studioWorkspaceId: "team-a", repositoryIds: [repo.id] }, "admin");
  const app = Fastify();
  installAccess(app, parseCredentials([...identities, { id: "team-a-operator", role: "operator", workspaces: ["team-a"], token: token("team-a-operator") }], "https://studio.test"));
  await registerRoutes(app, p);
  try {
    const created = await app.inject({ method: "POST", url: "/api/initiatives", headers: bearer("team-a-operator"), payload: { title: "Mine", objective: "Mine", repositoryIds: [repo.id], workflow: "feature" } });
    assert.equal(created.statusCode, 200, created.body);
    assert.equal(created.json().projectId, "pa", "not the default project, which this operator cannot see");
    assert.equal((await app.inject({ url: `/api/initiatives/${created.json().id}/summary`, headers: bearer("team-a-operator") })).statusCode, 200, "the creator can read their own task");
    // someone who sees everything still gets the first project holding the repository, default first
    const open = await app.inject({ method: "POST", url: "/api/initiatives", headers: bearer("operator"), payload: { title: "Any", objective: "Any", repositoryIds: [repo.id], workflow: "feature" } });
    assert.equal(open.json().projectId, "default");
  } finally {
    await app.close();
  }
});
