import { DATA, waitFor } from "./helpers.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { DockerRuntimeAdapter } from "../adapters/runtime-docker/index.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { checkedGit, run } from "../packages/common/fsutil.ts";
import type { ExecutionAttempt, ExecutionPlan, PhysicalRuntimePlan, RuntimeHandle, ToolInvocation } from "../packages/contracts/index.ts";
import { ComponentRegistry } from "../packages/environment-factory/component-registry.ts";
import { LeaseManager } from "../packages/execution-runtime/lease-manager.ts";
import { OperationalStore } from "../packages/persistence/store.ts";
import { approvedPlanDigest } from "../packages/planning-engine/supervisor.ts";
import { BRIEF_SAMPLES } from "../packages/prompts/samples.ts";
import { BRIDGE_SHA256, IMAGE_SERVER } from "../packages/studio-tools/bridge-image.ts";
import { openStudioTools, type StudioMcpConfig } from "../packages/studio-tools/broker.ts";
import { compileToolManifest, toolGrant } from "../packages/studio-tools/registry.ts";

const docker = {
  skip: process.env.DEVSTUDIO_TEST_DOCKER !== "1" && process.env.DEVSTUDIO_TEST_TOOLS_DOCKER !== "1" &&
    "set DEVSTUDIO_TEST_DOCKER=1 with Docker running",
  timeout: 350_000,
};
const grants = [toolGrant("package.get_spec"), toolGrant("contract.get_schema")];

function fixtureLayer() {
  const registry = new ComponentRegistry();
  return registry.recipeFor(registry.get("harness.fixture")!, "1.0.0").docker!.run;
}

test("the locked harness recipe pins the SDK and verifies the installed bridge digest", () => {
  const recipe = fixtureLayer().join("\n");
  assert.match(recipe, /@modelcontextprotocol\/sdk@\d+\.\d+\.\d+/);
  assert.ok(recipe.includes(BRIDGE_SHA256 + "  " + IMAGE_SERVER));
  assert.match(recipe, /sha256sum -c/);
});

test("Docker isolates simultaneous attempts, rejects a substituted ticket and closes cancelled or fenced channels", docker, async t => {
  const dir = join(DATA, "channels");
  mkdirSync(dir);
  const artifacts = new ArtifactStore(dir);
  const adapter = new DockerRuntimeAdapter(artifacts);
  const leases = new LeaseManager(new OperationalStore(dir));
  const imageKey = "sha256:" + randomUUID().replaceAll("-", "");
  const physical: PhysicalRuntimePlan = {
    id: "relay", runtime: "docker", runnerId: "local-docker", poolId: "local", imageKey, dependencyCacheKey: "-", environmentDigest: "relay",
    cacheStatus: "miss", reuseStrategy: "component-composition", candidates: [], estimatedProvisioningSeconds: 1,
    resources: { cpu: 1, memoryGB: 1, diskGB: 1, profile: "standard-implementation" },
    artifacts: [{ kind: "dockerfile", name: "Dockerfile", content: "FROM node:22-bookworm-slim\n" + fixtureLayer().map(s => "RUN " + s + "\n").join("") }],
  };
  const cleanup: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    await run("docker", ["image", "rm", "devstudio/env:" + imageKey.slice(7, 19)]);
  });
  const wp = structuredClone(BRIEF_SAMPLES.feature.workPackage);
  wp.spec.toolGrants = grants;
  const plan: ExecutionPlan = { id: "plan", approved: true, initiativeId: "task", revision: 1, createdAt: "", conflicts: [], planner: "test",
    solutionDesign: { components: [], contracts: [], decisions: [], summary: "" }, packages: [wp] };
  plan.approvedDigest = approvedPlanDigest(plan);

  async function connect(runtime: RuntimeHandle, config: StudioMcpConfig) {
    const transport = new StdioClientTransport({ command: "docker", args: ["exec", "-i", runtime.runtimeId, config.command, ...config.args], stderr: "ignore" });
    cleanup.push(() => transport.close());
    const client = new Client({ name: "test", version: "1" });
    await client.connect(transport);
    return client;
  }
  async function start(id: string) {
    const workspace = join(dir, id);
    mkdirSync(workspace);
    const runtime = await adapter.provision(physical, workspace);
    cleanup.push(() => adapter.release(runtime));
    const base = { executionId: id, workspaceId: id, resourceKey: id, environmentDigest: "env", environmentRevision: 1, runnerId: "local-docker", runtimeId: runtime.runtimeId };
    const lease = leases.acquire(base);
    const execution: ExecutionAttempt = { executionId: id, leaseId: lease.leaseId, workspaceId: id, state: "Running",
      planId: plan.id, initiativeId: plan.initiativeId, workPackageId: wp.metadata.id, harness: "fixture", attempt: 1, startedAt: "", idempotencyKey: id,
      integration: { id: "fixture.cli", requested: "auto", reason: "test" }, steering: [] };
    const manifest = compileToolManifest(plan, wp.metadata.id, id, "fixture.cli", "docker", "docker");
    const invocations: ToolInvocation[] = [];
    const binding = { lease, leases, plan, execution, manifest, artifacts, onInvocation: (i: ToolInvocation) => invocations.push(i), isActive: () => true };
    const channel = await openStudioTools(binding, runtime);
    cleanup.push(channel.close);
    const read = async (path: string) => JSON.parse((await run("docker", ["exec", runtime.runtimeId, "cat", path])).stdout);
    const secret = await read(channel.config.args[1]);
    const inspect = await run("docker", ["inspect", runtime.runtimeId]);
    assert.equal(inspect.code, 0);
    assert.ok(!inspect.stdout.includes(secret.ticket) && !inspect.stdout.includes(secret.socketPath));
    assert.ok(!JSON.stringify(channel.config).includes(secret.ticket));
    assert.deepEqual(await read(channel.configPath), { mcpServers: { studio: channel.config } });
    assert.match(channel.configPath, /^\/tmp\/ds-mcp-/);
    const client = await connect(runtime, channel.config);
    assert.ok(!(await client.callTool({ name: "package.get_spec", arguments: {} })).isError);
    return { base, binding, runtime, client, channel, secret, execution, invocations };
  }
  const first = await start("first");
  const other = await start("retry");
  // A known path is invisible to the sibling container. Even a host-created exec in the
  // right container cannot use the socket with an absent or sibling credential.
  const post = `const http = require('node:http');
    const {socketPath, ticket} = JSON.parse(require('node:fs').readFileSync(0, "utf8"));
    const req = http.request({socketPath,method:"POST",path:"/mcp",headers:{authorization:"Bearer " + ticket}},
      res => console.log(res.statusCode)); req.on("error", e => console.log(e.code)); req.end('{"op":"list"}');`;
  async function attempt(target: RuntimeHandle, ticket: string) {
    return (await run("docker", ["exec", "-i", target.runtimeId, "node", "-e", post],
      { input: JSON.stringify({ socketPath: first.secret.socketPath, ticket }) })).stdout.trim();
  }
  assert.equal(await attempt(other.runtime, first.secret.ticket), "ENOENT");
  assert.equal(await attempt(first.runtime, ""), "403");
  assert.equal(await attempt(first.runtime, other.secret.ticket), "403");
  await assert.rejects(openStudioTools(first.binding, other.runtime), /different runtime/);
  first.execution.state = "Cancelled";
  leases.acquire({ ...other.base, workspaceId: "new", executionId: "superseding" });
  for (const entry of [first, other]) {
    assert.ok((await entry.client.callTool({ name: "package.get_spec", arguments: {} })).isError);
    assert.deepEqual(entry.invocations.map(i => i.outcome), ["succeeded", "denied"]);
    await entry.channel.close();
    await assert.rejects(entry.client.listTools(), /channel unavailable/);
    assert.notEqual((await run("docker", ["exec", entry.runtime.runtimeId, "test", "-e", dirname(entry.channel.configPath)])).code, 0);
  }
  assert.equal((await run("docker", ["exec", "-u", "0", first.runtime.runtimeId, "sh", "-c", `chmod u+w ${IMAGE_SERVER} && echo changed >> ${IMAGE_SERVER}`])).code, 0);
  await assert.rejects(openStudioTools({ ...first.binding,
    execution: { ...first.execution, state: "Running" } }, first.runtime), /digest mismatch/);
});

for (const protocol of ["cli", "acp"] as const) for (const review of [false, true]) {
  test(`Docker fixture.${protocol} discovers and calls both Studio tools for ` + (review ? "read-only review" : "coding"), docker, async () => {
    const dir = join(DATA, protocol, review ? "review" : "coding");
    const source = join(dir, "source");
    mkdirSync(source, { recursive: true });
    await checkedGit(source, "init", "-q", "-b", "main");
    writeFileSync(join(source, "README.md"), "# baseline\n");
    await checkedGit(source, "add", "README.md");
    await checkedGit(source, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "baseline");
    const studio = await createPlatform({ dataDir: dir, reconcile: false });
    assert.ok(studio.dockerCaps.available, studio.dockerCaps.reason);
    studio.registry.get("harness.fixture")!.spec.harnessSettings = { integration: "auto", protocol };
    const repo = await studio.registerRepository(source);
    const task = review ? await studio.createInitiative("Review", "Review README.md", [repo.id], "review")
      : await studio.createInitiative("Add notes", "Write notes.txt", [repo.id], "feature", { test: "test -f notes.txt" });
    const plan = await studio.planInitiative(task.id);
    const wp = plan.packages[0];
    wp.spec.toolGrants = structuredClone(grants);
    if (!review) wp.spec.scope = { writable: ["notes.txt"], protected: [] };
    wp.spec.execution.resources = { cpu: 1, memoryGB: 1 };
    wp.spec.execution.maxAttempts = 1;
    wp.spec.execution.fixture = review ? { report: { reviewedPaths: ["README.md"], findings: [] } }
      : { edits: [{ path: "notes.txt", content: "ok\n" }] };
    studio.approvePlan(plan.id);
    const ex = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture", runnerId: studio.local.runnerId + "-docker" });
    await waitFor(() => ["Succeeded", "Failed", "Cancelled"].includes(ex.state), 340_000, 100);
    assert.equal(ex.state, "Succeeded", ex.error);
    assert.equal(ex.placement?.runtime, "docker");
    assert.equal(ex.integration?.id, "fixture." + protocol);
    assert.equal(ex.tools?.attached[0].relay, "docker");
    assert.equal(ex.tools?.attached[0].probe.ok, true);
    assert.deepEqual(ex.tools?.invocations.map(i => i.tool).sort(), grants.map(g => g.id).sort());
    assert.ok(ex.tools?.invocations.every(i => i.outcome === "succeeded" && i.outputBytes > 0));
    const cs = ex.changeSetId && studio.store.state.changeSets[ex.changeSetId];
    const diff = cs ? studio.artifacts.get(cs.diffRef)!.toString() : "";
    if (review) assert.equal(diff, "");
    else assert.match(diff, /notes.txt/);
    const evidence = studio.artifacts.get(ex.evidenceRef!)!.toString();
    const events = studio.ledger.query({ executionId: ex.executionId });
    assert.doesNotMatch([diff, evidence, JSON.stringify([ex, events])].join("\n"),
      /DEVSTUDIO_TOOL_|ds-mcp-|devstudio-mcp\.mjs|--studio-mcp-config|broker\.sock|channel\.json|mcpServers/);
  });
}
