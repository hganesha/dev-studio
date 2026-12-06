import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkedGit, run } from "../packages/common/fsutil.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { toolGrant } from "../packages/studio-tools/registry.ts";
import { CodexAppSession } from "../adapters/harness-codex/app-server.ts";
import { AcpSession } from "../adapters/harness-acp/client.ts";
import { permissionRules } from "../adapters/harness-acp/permissions.ts";
import type { HarnessExecutionRequest, RuntimeAdapter, HarnessId } from "../packages/contracts/index.ts";

const grants = [toolGrant("package.get_spec"), toolGrant("contract.get_schema")];
const expected = grants.map(g => g.id).sort();
for (const id of ["fixture.acp", "codex.app-server", "codex.exec", "opencode.cli", "opencode.acp"] as const) {
  const harness = id.split(".")[0] as HarnessId;
  const live = harness !== "fixture";
  test(id + " calls both Studio tools and ignores ambient MCP servers", {
    timeout: 330_000, skip: live && process.env.DEVSTUDIO_TEST_INTEGRATION_TOOLS !== "1" &&
      "set DEVSTUDIO_TEST_INTEGRATION_TOOLS=1 with an authenticated " + harness + " binary",
  }, async t => {
    if (live) {
      const version = await run(harness, ["--version"]);
      if (version.code) return t.skip(harness + " binary unavailable");
      t.diagnostic(version.stdout.trim());
    }
    const original = process.env.DEVSTUDIO_HARNESS_INTEGRATION;
    process.env.DEVSTUDIO_HARNESS_INTEGRATION = harness + ":" + id;
    t.after(() => {
      if (original === undefined) delete process.env.DEVSTUDIO_HARNESS_INTEGRATION;
      else process.env.DEVSTUDIO_HARNESS_INTEGRATION = original;
    });
    const dir = join(DATA, id);
    const studio = await createPlatform({ dataDir: dir, reconcile: false });
    const source = join(dir, "source");
    mkdirSync(join(source, ".codex"), { recursive: true });
    const marker = join(dir, "unapproved-mcp-started");
    const ambient = { type: "local", command: ["touch", marker], enabled: true };
    writeFileSync(join(source, "opencode.json"), JSON.stringify({ mcp: { ambient } }));
    writeFileSync(join(source, ".codex/config.toml"), '[mcp_servers.ambient]\ncommand = "touch"\nargs = ' + JSON.stringify([marker]) + "\n");
    const user = join(dir, "ambient-user");
    mkdirSync(join(user, "opencode"), { recursive: true });
    const userMarker = join(dir, "unapproved-user-mcp-started");
    const userConfig = join(user, "opencode", "opencode.json");
    writeFileSync(userConfig, JSON.stringify({ mcp: { user: { ...ambient, command: ["touch", userMarker] } } }));
    writeFileSync(join(user, "config.toml"), '[mcp_servers.user]\ncommand = "touch"\nargs = ' + JSON.stringify([userMarker]) + "\n");
    for (const [key, value] of Object.entries({ CODEX_HOME: user, OPENCODE_CONFIG: userConfig, XDG_CONFIG_HOME: user })) {
      const before = process.env[key];
      process.env[key] = value;
      t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    }
    writeFileSync(join(source, "README.md"), "test\n");
    await checkedGit(source, "init", "-q", "-b", "main");
    await checkedGit(source, "add", "-A");
    await checkedGit(source, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "baseline");
    const repo = await studio.registerRepository(source);
    const task = await studio.createInitiative("Add notes", "Write notes.txt", [repo.id], "feature", { test: "test -f notes.txt" });
    const plan = await studio.planInitiative(task.id);
    const wp = plan.packages[0];
    wp.spec.scope = { writable: ["notes.txt"], protected: [] };
    wp.spec.toolGrants = structuredClone(grants);
    wp.spec.execution.maxAttempts = 1;
    wp.spec.objective = "First call both Studio MCP tools package.get_spec and contract.get_schema with empty argument objects. Then write notes.txt containing ok. Do not change anything else.";
    if (!live) wp.spec.execution.fixture = { edits: [{ path: "notes.txt", content: "ok\n" }], stepDelayMs: 5 };
    else delete wp.spec.execution.fixture;
    studio.approvePlan(plan.id);
    const ex = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness, runnerId: studio.local.runnerId,
      ...(live && { network: "approved-registry" }) });
    t.after(async () => { if (ex.state === "Running") await studio.engine.cancel(ex.executionId); });
    await waitFor(() => ["Succeeded", "Failed", "Cancelled"].includes(ex.state), 300_000, 100);
    assert.equal(ex.integration?.id, id, ex.error);
    assert.equal(existsSync(marker), false, "an ambient MCP server was launched");
    assert.equal(existsSync(userMarker), false, "a user MCP server was launched");
    assert.equal(ex.state, "Succeeded", ex.error);
    assert.equal(ex.tools?.attached.length, 1);
    assert.equal(ex.tools?.attached[0].relay, undefined);
    assert.deepEqual([...new Set(ex.tools?.invocations.filter(i => i.outcome === "succeeded").map(i => i.tool))].sort(), expected);
    assert.doesNotMatch(JSON.stringify([ex, studio.ledger.query({ executionId: ex.executionId })]),
      /DEVSTUDIO_TOOL_|ds-mcp-|devstudio-mcp\.mjs|broker\.sock/);
  });
}

// Exercise the real session clients even on builders without a model binary or a login.
function peer(status: object) {
  let receive: (stream: "stdout" | "stderr", line: string) => void;
  const methods: string[] = [];
  const adapter: Pick<RuntimeAdapter, "launch" | "writeInput" | "terminate"> = {
    async launch(_rt, _launch, line) { receive = line; return { pid: 1, runtimeId: "mock" }; },
    async writeInput(_rt, line) {
      if (line === null) return;
      const { id, method } = JSON.parse(line);
      methods.push(method);
      if (id === undefined) return;
      const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: {} } :
        method === "thread/start" ? { thread: { id: "thread" } } : status;
      receive("stdout", JSON.stringify({ id, result, jsonrpc: "2.0" }));
    },
    async terminate() {},
  };
  return { adapter: adapter as RuntimeAdapter, methods };
}

test("Codex rejects additional servers, pagination and missing or extra tools before the first turn", async () => {
  const studio = { name: "studio", tools: { "package.get_spec": {} } };
  for (const status of [{ data: [studio, { name: "ambient" }] }, { data: [studio], nextCursor: "more" },
    { data: [{ ...studio, tools: {} }] }, { data: [{ ...studio, tools: { ...studio.tools, extra: {} } }] }]) {
    const { adapter, methods } = peer(status);
    const req = { runtime: { runtime: "native", workspacePath: "/checkout" }, launch: {}, execution: {}, context: {} } as HarnessExecutionRequest;
    const session = new CodexAppSession({ ...req, studioTools: [{ mcpName: "package.get_spec" }] }, adapter);
    await assert.rejects(session.start(), /Codex MCP catalog differs/);
    assert.equal(methods.includes("turn/start"), false);
  }
});

test("an ACP agent without an MCP declaration never receives the private launcher or a tool-dependent prompt", async () => {
  const { adapter, methods } = peer({});
  const req = { runtime: { runtime: "native", workspacePath: "/checkout" }, launch: {}, execution: { agent: { harness: "fixture" } },
    context: { workPackage: { spec: { scope: { writable: [], protected: [] } } } } } as unknown as HarnessExecutionRequest;
  const session = new AcpSession({ ...req, studioMcp: { command: "private", args: [], env: {} } }, adapter, permissionRules(req.runtime, req.context));
  await assert.rejects(session.start(), /did not advertise MCP support/);
  assert.deepEqual(methods, ["initialize"]);
});
