import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkedGit } from "../packages/common/fsutil.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { compileToolManifest, toolGrant } from "../packages/studio-tools/registry.ts";
import { attachClaudeTools, claudeAdapter } from "../adapters/harness-claude/index.ts";
import type { WorkPackage } from "../packages/contracts/index.ts";

const both = [toolGrant("package.get_spec"), toolGrant("contract.get_schema")];
let platformPromise: ReturnType<typeof createPlatform> | undefined;
async function setup(name: string, grants?: WorkPackage["spec"]["toolGrants"], report = false) {
  const studio = await (platformPromise ??= createPlatform({ dataDir: DATA, reconcile: false }));
  const source = join(DATA, name + "-source");
  mkdirSync(source);
  await checkedGit(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "README.md"), "# baseline\n");
  writeFileSync(join(source, ".mcp.json"), JSON.stringify({ mcpServers: { ambient: { command: "touch", args: [".devstudio/ambient"] } } }));
  await checkedGit(source, "add", "-A");
  await checkedGit(source, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "baseline");
  const repo = await studio.registerRepository(source);
  const initiative = report ? await studio.createInitiative("Review", "Review README.md", [repo.id], "review")
    : await studio.createInitiative("Add notes", "Write notes.txt", [repo.id], "feature", { test: "test -f notes.txt" });
  const plan = await studio.planInitiative(initiative.id);
  const wp = plan.packages[0];
  if (grants) wp.spec.toolGrants = structuredClone(grants);
  if (!report) wp.spec.scope = { writable: ["notes.txt"], protected: [] };
  wp.spec.execution.maxAttempts = 1;
  wp.spec.execution.fixture = { stepDelayMs: 5, recordPrompt: { prompt: ".devstudio/prompt" },
    ...(report ? { report: { reviewedPaths: ["README.md"], findings: [] } } : { edits: [{ path: "notes.txt", content: "ok\n" }] }) };
  async function dispatch(harness: "fixture" | "claude" = "fixture") {
    studio.approvePlan(plan.id);
    const ex = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness, runnerId: studio.local.runnerId,
      ...(harness === "claude" && { network: "approved-registry" }) });
    await waitFor(() => ["Succeeded", "Failed", "Cancelled"].includes(ex.state), 150_000, 50);
    return ex;
  }
  return { studio, plan, wp, dispatch };
}

for (const report of [false, true]) {
  test("native fixture discovers and calls the approved catalog for " + (report ? "read-only review" : "coding"), async () => {
    const { studio, dispatch } = await setup(report ? "review" : "coding", both, report);
    const ex = await dispatch();
    assert.equal(ex.state, "Succeeded", ex.error);
    const tools = ex.tools!;
    assert.match(tools.manifestDigest, /^sha256:/);
    assert.equal(tools.attached.length, 1);
    assert.equal(tools.attached[0].probe.ok, true);
    assert.equal(tools.attached[0].transport, "stdio");
    assert.deepEqual(tools.invocations.map(i => i.tool).sort(), both.map(t => t.id).sort());
    assert.ok(tools.invocations.every(i => i.outcome === "succeeded" && i.outputBytes > 0 && i.manifestDigest === tools.manifestDigest));
    const workspace = join(studio.dataDir, "workspaces", ex.workspaceId!);
    assert.equal(existsSync(join(workspace, ".devstudio/ambient")), false);
    const events = studio.ledger.query({ executionId: ex.executionId });
    const start = events.find(e => (e.payload as any).kind === "session.started")!.payload as any;
    assert.equal(start.data.surfaces.mcp.attached, true);
    const cs = ex.changeSetId && studio.store.state.changeSets[ex.changeSetId];
    const diff = cs ? studio.artifacts.get(cs.diffRef)!.toString() : "";
    if (report) assert.equal(diff, "");
    else assert.match(diff, /notes.txt/);
    const evidence = studio.artifacts.get(ex.evidenceRef!)!.toString();
    const prompt = readFileSync(join(workspace, ".devstudio/prompt"), "utf8");
    assert.match(prompt, /package\.get_spec/);
    assert.doesNotMatch([prompt, diff, evidence, JSON.stringify([ex, events])].join("\n"),
      /DEVSTUDIO_TOOL_|ds-mcp-|devstudio-mcp\.mjs|--studio-mcp-config|broker\.sock|mcpServers/);
  });
}
test("legacy plans cannot gain tools from ambient configuration or a previous attachment", async () => {
  const { dispatch, studio } = await setup("legacy");
  const ex = await dispatch();
  assert.equal(ex.state, "Succeeded", ex.error);
  assert.deepEqual(ex.tools!.attached, []);
  assert.deepEqual(ex.tools!.invocations, []);
  const started = studio.ledger.query({ executionId: ex.executionId }).find(e => (e.payload as any).kind === "session.started")!.payload as any;
  assert.equal(started.data.surfaces.mcp.attached, false);
});
for (const [name, override, expected] of [["unknown", { id: "unknown" }, /missing/], ["mismatch", { schemaDigest: "x" }, /schema mismatch/]] as const) {
  test("required tool " + name + " blocks before the first turn", async () => {
    const { dispatch } = await setup(name, [{ ...both[0], ...override }]);
    const ex = await dispatch();
    assert.equal(ex.state, "Failed");
    assert.match(ex.blocked!.reasons[0], expected);
    assert.equal(ex.sessionId, undefined);
    assert.equal(ex.leaseId, undefined);
    assert.deepEqual(ex.tools!.invocations, []);
  });
}
test("Docker and pull placements cannot satisfy a required native relay", async () => {
  const { studio, plan, wp } = await setup("unrelayed", both);
  studio.approvePlan(plan.id);
  for (const mode of ["docker", "remote"] as const) {
    const manifest = compileToolManifest(plan, wp.metadata.id, "attempt", "fixture.cli", mode);
    assert.equal(manifest.tools.length, 0);
    assert.match(manifest.blockedReasons.join(" "), /no relay/);
  }
});
test("Claude has a strict empty MCP catalog before controller attachment", async () => {
  const adapter = claudeAdapter();
  const launch = await adapter.prepare({ renderedBrief: { text: "task", launchPrompt: "task" }, workPackage: { spec: { execution: {} } } } as any,
    { runtime: "native", workspacePath: DATA } as any);
  assert.ok(launch.args.includes("--strict-mcp-config"));
  assert.deepEqual(JSON.parse(launch.args[launch.args.indexOf("--mcp-config") + 1]), { mcpServers: {} });
  const { TOOL_REGISTRY } = await import("../packages/studio-tools/registry.ts");
  attachClaudeTools(launch, "/private/attempt-config", [TOOL_REGISTRY["contract.get_schema"]]);
  assert.equal(launch.args[launch.args.indexOf("--mcp-config") + 1], "/private/attempt-config");
  assert.deepEqual(launch.args.filter(arg => arg.startsWith("mcp__")), ["mcp__studio__contract_get_schema"]);
});
test("live Claude calls both Studio tools under strict configuration", {
  skip: process.env.DEVSTUDIO_TEST_CLAUDE_TOOLS !== "1" && "set DEVSTUDIO_TEST_CLAUDE_TOOLS=1 on an authenticated native Claude runner",
  timeout: 180_000,
}, async () => {
  const { studio, wp, dispatch } = await setup("live-claude", both);
  delete wp.spec.execution.fixture;
  wp.spec.objective = "First use both Studio MCP tools package.get_spec and contract.get_schema, each with an empty argument object. Then create notes.txt containing ok. Do not change anything else.";
  if (process.env.DEVSTUDIO_CLAUDE_TOOLS_MODEL) wp.spec.execution.model = process.env.DEVSTUDIO_CLAUDE_TOOLS_MODEL;
  const ex = await dispatch("claude");
  assert.equal(ex.state, "Succeeded", ex.error);
  assert.equal(existsSync(join(studio.dataDir, "workspaces", ex.workspaceId!, ".devstudio/ambient")), false);
  assert.deepEqual([...new Set(ex.tools!.invocations.filter(i => i.outcome === "succeeded").map(i => i.tool))].sort(), both.map(t => t.id).sort());
});
