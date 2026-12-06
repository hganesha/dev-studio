import "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliHarnessAdapter, SESSION_RETENTION, PORTABLE_RESUME_NOTE } from "../adapters/harness-common/base.ts";
import { claudeAdapter } from "../adapters/harness-claude/index.ts";
import { opencodeAdapter } from "../adapters/harness-opencode/index.ts";
import { piAdapter } from "../adapters/harness-pi/index.ts";
import { checkedGit } from "../packages/common/fsutil.ts";

/** A runtime adapter whose processes finish on demand, so a test controls exactly when a session ends. */
const fakeRuntime = () => {
  const exits: ((code: number) => void)[] = [];
  const adapter: any = {
    launch: async (_rt: any, _spec: any, onLine: any, onExit: any) => {
      onLine("stdout", "hello");
      exits.push((code) => onExit(code));
      return { pid: 1 };
    },
    terminate: async () => {},
  };
  return { adapter, exits };
};

const fakeHarness = () => new CliHarnessAdapter({
  id: "fixture", binary: process.execPath, versionArgs: ["--version"],
  capabilities: { integration: { preferred: "fixture.cli", fallback: null }, session: "s", eventTransport: "e", permissions: "p", context: "c", modelSelection: "m", customTools: "t",
    supports: { steer: false, resume: false, approvals: false, cancel: true, structuredEvents: true, mcp: false } },
  credentialEnv: [], credentialFiles: [], buildArgs: () => [],
  normalize: (line) => [{ type: "message", at: new Date().toISOString(), text: line }],
});

const request = (workspacePath: string): any => ({ runtime: { runtime: "native", workspacePath, env: {} }, launch: { command: "x", args: [], env: {}, cwd: workspacePath }, execution: {}, context: {} });

const repo = async () => {
  const workspace = mkdtempSync(join(tmpdir(), "retention-"));
  await checkedGit(workspace, "init", "-q", "-b", "main");
  await checkedGit(workspace, "-c", "user.name=t", "-c", "user.email=t@local", "commit", "--allow-empty", "-qm", "base");
  return workspace;
};

test("headless harnesses say what they cannot do, and resume is reported as checkpoint-based", async () => {
  for (const make of [claudeAdapter, opencodeAdapter, piAdapter]) {
    const caps = await make().discover();
    assert.equal(caps.supports.resume, false, `${caps.harness} resume uses the portable checkpoint, not a provider session`);
    assert.equal(caps.supports.approvals, false);
    assert.ok(caps.limitations?.some((l) => /cannot ask for approval/.test(l)), `${caps.harness} must state that it cannot ask for approval`);
    assert.ok(caps.limitations?.includes(PORTABLE_RESUME_NOTE));
  }
});

test("finished sessions are evicted once collected, keeping a bounded recent window", async () => {
  const workspace = await repo();
  const harness = fakeHarness(); const { adapter, exits } = fakeRuntime();
  const sessions = () => (harness as any).sessions as Map<string, unknown>;
  const handles = [];
  for (let i = 0; i < SESSION_RETENTION + 15; i++) {
    const handle = await harness.start(request(workspace), adapter);
    exits.shift()!(0);
    await harness.collect(handle, request(workspace).runtime);
    handles.push(handle);
  }
  assert.equal(sessions().size, SESSION_RETENTION, "memory stays bounded");
  const recent = handles.at(-1)!;
  const seen = []; for await (const event of harness.events(recent)) seen.push(event.type);
  assert.deepEqual(seen, ["session.started", "message", "completed"], "events() on a recently finished session still works");
  assert.equal((await harness.inspect(recent)).state, "completed");
  assert.equal((await harness.inspect(handles[0])).state, "unknown", "the oldest finished session was dropped");
});

test("running or uncollected sessions are never evicted", async () => {
  const workspace = await repo();
  const harness = fakeHarness(); const { adapter, exits } = fakeRuntime();
  const running = await harness.start(request(workspace), adapter);
  const uncollected = await harness.start(request(workspace), adapter);
  exits[1](0);
  for (let i = 0; i < SESSION_RETENTION + 5; i++) {
    const h = await harness.start(request(workspace), adapter);
    await harness.cancel(h);          // cancelled while running, then the process ends
    exits[exits.length - 1](143);
  }
  assert.equal((await harness.inspect(running)).state, "running");
  assert.equal((await harness.inspect(uncollected)).state, "completed");
  assert.ok(((harness as any).sessions as Map<string, unknown>).size <= SESSION_RETENTION + 2);
});

test("upstream MCP declarations and installed tools are reported independently", async () => {
  const { createHarnessRegistry, resolveHarnessAdapter } = await import("../adapters/harness-common/registry.ts");
  const registry = createHarnessRegistry();
  for (const [id, adapter] of Object.entries(registry)) {
    const caps = await adapter.discover();
    assert.equal(caps.surfaces.mcp.declared, ["claude", "codex", "opencode", "fixture"].includes(id), id);
    assert.equal(caps.surfaces.mcp.attached, false, id);
    assert.equal(caps.supports.mcp, false, id);
    assert.equal(caps.surfaces.mcp.probe, undefined);
    for (const surface of Object.values(caps.surfaces)) {
      assert.equal(typeof surface.declared, "boolean");
      assert.equal(typeof surface.attached, "boolean");
    }
  }
  const fixture = await resolveHarnessAdapter(registry, "fixture", "fixture.acp").discover();
  assert.equal(fixture.surfaces.acp.declared, true);
  assert.equal(fixture.surfaces.acp.attached, true);
  assert.equal(fixture.surfaces.acp.probe?.ok, true);
  assert.ok(Date.parse(fixture.surfaces.acp.probe!.at));
  assert.equal(fixture.surfaces.mcp.attached, false);
});
