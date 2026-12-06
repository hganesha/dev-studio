/**
 * Adapter conformance suite (§43/§52). Every harness and runtime adapter must satisfy the same contract so
 * the control plane can treat them uniformly. Runs offline: CLI harnesses are exercised through their event
 * normalisers using representative transcript lines; installed harnesses additionally get a live discover().
 *
 *   npm run conformance
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHarnessRegistry } from "../adapters/harness-common/registry.ts";
import { NativeRuntimeAdapter } from "../adapters/runtime-native/index.ts";
import { RemoteRuntimeAdapter } from "../adapters/runtime-remote/index.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HARNESS_METHODS = ["discover", "preflight", "prepare", "start", "events", "inspect", "respondToApproval", "steer", "cancel", "resume", "collect"] as const;
const RUNTIME_METHODS = ["discover", "provision", "enforce", "hydrate", "launch", "inspect", "checkpoint", "terminate", "release"] as const;
const EVENT_TYPES = new Set(["session.started", "message", "tool.started", "tool.completed", "approval.requested", "environment.expansion.requested", "error", "completed", "raw"]);

/** Representative transcript lines per harness (shapes from each tool's structured output mode). */
const TRANSCRIPTS: Record<string, { line: string; expect: string }[]> = {
  codex: [
    { line: JSON.stringify({ type: "thread.started", thread_id: "t-1" }), expect: "message" },
    { line: JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "npm test" } }), expect: "tool.started" },
    { line: JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 0 } }), expect: "tool.completed" },
    { line: JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: [{ path: "src/a.ts" }] } }), expect: "tool.completed" },
    { line: JSON.stringify({ type: "turn.failed", error: { message: "boom" } }), expect: "error" },
  ],
  claude: [
    { line: JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "a.ts" } }] } }), expect: "tool.started" },
    { line: JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "done" }] } }), expect: "message" },
  ],
  opencode: [{ line: JSON.stringify({ type: "message.part.updated", part: { type: "tool", tool: "bash", state: { status: "completed" } } }), expect: "tool.completed" }],
  pi: [{ line: JSON.stringify({ type: "tool_execution_start", toolName: "edit" }), expect: "tool.started" }],
};

const harnesses = createHarnessRegistry();

for (const [id, h] of Object.entries(harnesses)) {
  test(`harness:${id} implements CodingHarnessAdapter (§25)`, async () => {
    for (const m of HARNESS_METHODS) assert.equal(typeof (h as any)[m], "function", `${id}.${m} missing`);
    const caps = await h.discover();
    assert.equal(caps.harness, id);
    for (const k of ["integration", "session", "eventTransport", "permissions", "context", "supports"]) assert.ok((caps as any)[k], `${id} capability '${k}' missing`);
    for (const k of ["steer", "resume", "approvals", "cancel", "structuredEvents", "mcp"]) assert.equal(typeof caps.supports[k as keyof typeof caps.supports], "boolean");
    if (!caps.available) assert.ok(caps.unsupportedReason, `${id}: unavailable harness must explain why (no silent fallback)`);
    const auth = h.authStatus();
    assert.equal(typeof auth.ok, "boolean");
    assert.doesNotMatch(auth.detail, /sk-[A-Za-z0-9]{8,}/, "auth status must never echo credential values");
  });
  const tx = TRANSCRIPTS[id];
  if (tx) test(`harness:${id} normalises structured output into AgentEvents`, () => {
    const norm = (h as any).cfg?.normalize as ((l: string) => any[]) | undefined;
    assert.ok(norm, `${id} exposes a normaliser`);
    for (const { line, expect } of tx) {
      const evs = norm(line);
      assert.ok(evs.length >= 1);
      for (const e of evs) { assert.ok(EVENT_TYPES.has(e.type), `unknown event type ${e.type}`); assert.ok(e.at); }
      assert.equal(evs[0].type, expect, `${id}: ${line}`);
    }
    assert.ok(["raw", "message"].includes(norm("plain non-json output")[0].type), "unstructured lines are preserved, never dropped");
  });
}

test("runtime:native implements RuntimeAdapter (§18) and reports real capabilities", async () => {
  const a = new NativeRuntimeAdapter(new ArtifactStore(mkdtempSync(join(tmpdir(), "conf-"))));
  for (const m of RUNTIME_METHODS) assert.equal(typeof (a as any)[m], "function", `native.${m} missing`);
  const caps = await a.discover();
  assert.equal(caps.runtime, "native"); assert.equal(caps.available, true);
});

for (const kind of ["vmss-docker", "dedicated-vm", "remote", "kubernetes"] as const) {
  test(`runtime:${kind} reports capability gaps explicitly instead of simulating success`, async () => {
    const a = new RemoteRuntimeAdapter(kind);
    for (const m of RUNTIME_METHODS) assert.equal(typeof (a as any)[m], "function");
    const caps = await a.discover();
    assert.equal(caps.available, false); assert.ok(caps.reason);
    await assert.rejects((a as any).provision(), /no live runner daemon/);
  });
}

test("harness:fixture@acp implements the harness contract and negotiates ACP v1", async () => {
  const { resolveHarnessAdapter } = await import("../adapters/harness-common/registry.ts");
  const adapter = resolveHarnessAdapter(harnesses, "fixture", "fixture.acp");
  for (const method of HARNESS_METHODS) assert.equal(typeof adapter[method], "function", method);
  const caps = await adapter.discover();
  assert.equal(caps.integration.active, "fixture.acp");
  assert.equal(caps.surfaces.acp.probe?.ok, true);
  assert.equal(caps.supports.approvals, true);
  assert.equal(caps.supports.steer, true);
  assert.equal(caps.surfaces.mcp.attached, false);
});

test("harness:opencode@acp negotiates the installed agent without a model turn", async t => {
  if (!(await harnesses.opencode.discover()).available) return t.skip("OpenCode executable unavailable on this runner");
  const { openCodeAcpAdapter } = await import("../adapters/harness-acp/adapter.ts");
  const adapter = openCodeAcpAdapter();
  const caps = await adapter.discover();
  assert.equal(caps.available, true, caps.unsupportedReason);
  assert.equal(caps.integration.active, "opencode.acp");
  assert.equal(caps.surfaces.acp.probe?.ok, true);
  assert.equal(caps.surfaces.mcp.attached, false);
  assert.equal(caps.supports.approvals, true);
});

test("harness:claude@acp negotiates the pinned agent without a model turn", async t => {
  const { claudeAcpAdapter } = await import("../adapters/harness-acp/bridges.ts");
  const { discoverHarnessCommand } = await import("../adapters/harness-common/credentials.ts");
  if ((await discoverHarnessCommand("claude-agent-acp", ["--version"])).code !== 0)
    return t.skip("Claude Agent ACP executable unavailable on this runner");
  const adapter = claudeAcpAdapter();
  for (const method of HARNESS_METHODS) assert.equal(typeof adapter[method], "function", method);
  const caps = await adapter.discover();
  assert.equal(caps.available, true, caps.unsupportedReason);
  assert.equal(caps.integration.active, "claude.acp");
  assert.equal(caps.surfaces.acp.probe?.version, "0.115.0");
  assert.equal(caps.surfaces.mcp.attached, false);
  assert.equal(caps.supports.approvals, true);
});

test("harness:pi@acp negotiates the pinned opt-in bridge without a model turn", async t => {
  const { run } = await import("../packages/common/fsutil.ts");
  if ((await run(process.platform === "win32" ? "where" : "which", ["pi-acp"])).code) {
    return t.skip("pi-acp executable unavailable on this runner");
  }
  const { resolveHarnessAdapter } = await import("../adapters/harness-common/registry.ts");
  const adapter = resolveHarnessAdapter(harnesses, "pi", "pi.acp");
  for (const method of HARNESS_METHODS) assert.equal(typeof adapter[method], "function", method);
  const caps = await adapter.discover();
  assert.equal(caps.available, true, caps.unsupportedReason);
  assert.equal(caps.integration.active, "pi.acp");
  assert.equal(caps.surfaces.acp.probe?.version, "0.0.35");
  assert.equal(caps.surfaces.mcp.attached, false);
  assert.equal(caps.supports.mcp, false);
  assert.equal(caps.supports.steer, true);
  assert.equal(caps.supports.approvals, true);
});
