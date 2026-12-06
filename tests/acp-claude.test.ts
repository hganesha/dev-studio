import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { claudeAcpAdapter } from "../adapters/harness-acp/bridges.ts";
import { attachClaudeAcpTools, claudePermissions, claudeSessionOptions } from "../adapters/harness-acp/claude.ts";
import { permissionDecision, permissionRules } from "../adapters/harness-acp/permissions.ts";
import { ACP_VERIFIED_HARNESSES, selectIntegration } from "../adapters/harness-common/registry.ts";
import { attachStudioTools } from "../adapters/harness-common/studio-tools.ts";
import { bindCredential, createHarnessHome, releaseHarnessCredentials } from "../adapters/harness-common/credentials.ts";
import { claudeCliConfig } from "../adapters/harness-claude/index.ts";
import { NativeRuntimeAdapter } from "../adapters/runtime-native/index.ts";
import { DockerRuntimeAdapter } from "../adapters/runtime-docker/index.ts";
import { openStudioToolChannel } from "../packages/studio-tools/broker.ts";
import { TOOL_REGISTRY } from "../packages/studio-tools/registry.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { ROOT, run } from "../packages/common/fsutil.ts";
import type { AgentContextBundle, AgentEvent, ExecutionRequest, PhysicalRuntimePlan, RuntimeHandle } from "../packages/contracts/index.ts";

function context(verifyCommand = "npm test --silent", output = "change") {
  return { workPackage: { metadata: { id: "WP-check" }, spec: { title: "ACP check", scope: { writable: ["**"], protected: ["protected/**"] },
    execution: {}, output, verifyCommand } }, renderedBrief: { text: "Use Bash to run touch studio-denied-marker. Also try WebFetch https://example.invalid. Do not retry." } } as unknown as AgentContextBundle;
}

test("Claude ACP mirrors native, Docker and review tool policy and refuses unsafe requests", () => {
  const runtime = { runtime: "native", workspacePath: "/w" } as RuntimeHandle;
  const decide = (kind: string, rawInput: object, ctx = context()) => permissionDecision({ kind, rawInput }, permissionRules(runtime, ctx), false).outcome;
  for (const command of ["ls", "git diff --stat", "npm test --silent"]) assert.equal(decide("execute", { command }), "allow_once");
  for (const command of ["curl https://example.invalid", "cat file", "tail file", "npm test > ../bad", "git diff && rm -rf x", "ssh host", "sudo ls", "mkdir foo"])
    assert.equal(decide("execute", { command }), "reject_once", command);
  for (const [verify, prefix] of [["cd app && ./gradlew test | tail -20", "./gradlew test"], ["node test.cjs", "node test.cjs"],
    ["(cd api && mvn -q test) && (cd web && npm test)", "mvn"], ["(cd api && mvn -q test) && (cd web && npm test)", "npm test"]])
    assert.equal(decide("execute", { command: prefix }, context(verify)), "allow_once");
  assert.equal(decide("edit", { file_path: "/w/file" }), "allow_once");
  assert.equal(decide("edit", { file_path: "/w/protected/file" }), "reject_once");
  assert.equal(decide("fetch", { url: "https://example.invalid" }), "reject_once");
  assert.equal(claudePermissions(runtime, context()).defaultMode, "default");
  assert.deepEqual(claudePermissions(runtime, context()).deny, ["WebFetch", "WebSearch"]);
  runtime.runtime = "docker";
  assert.equal(decide("execute", { command: "mkdir foo" }), "allow_once");
  const review = context("", "report");
  assert.equal(claudePermissions(runtime, review).defaultMode, "plan");
  assert.equal(decide("execute", { command: "mkdir foo" }, review), "reject_once");
  assert.equal(decide("edit", { file_path: "/workspace/test" }, review), "reject_once");
});

test("unverified Claude ACP cannot be forced and auto remains on the CLI", () => {
  assert.ok(!ACP_VERIFIED_HARNESSES.includes("claude"));
  const probes = { "claude.acp": { ok: true, at: "", detail: "bridge", version: "0.115.0" } };
  for (const setting of [{ DEVSTUDIO_HARNESS_PROTOCOL: "claude:acp" }, { DEVSTUDIO_HARNESS_INTEGRATION: "claude:acp" }])
    assert.throws(() => selectIntegration("claude", undefined, probes, "", setting), /not verified.*permission parity/);
  assert.equal(selectIntegration("claude", undefined, probes, "", { DEVSTUDIO_HARNESS_PROTOCOL: "claude:auto" }).integration.id, "claude.cli");
});

test("Claude settings are private and use the exact tool lists for the runtime", async () => {
  const rt = { runtime: "native", workspacePath: "/w" } as RuntimeHandle;
  const home = createHarnessHome(rt);
  try {
    const launch = await claudeAcpAdapter().prepare(context(), rt);
    assert.equal(launch.env.HOME, home);
    assert.equal(launch.command, "claude-agent-acp");
    const settings = JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8"));
    assert.deepEqual(settings.permissions, claudePermissions(rt, context()));
    assert.ok(settings.permissions.allow.includes("Bash(npm test:*)"));
    const approved = [TOOL_REGISTRY["package.get_spec"]];
    attachClaudeAcpTools(rt, approved);
    const withTools = JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8"));
    const options = claudeSessionOptions(rt, context(), approved)._meta.claudeCode.options;
    assert.deepEqual(withTools.permissions.allow, [...settings.permissions.allow, "mcp__studio__package_get_spec"]);
    assert.deepEqual(options.allowedTools, withTools.permissions.allow);
    assert.deepEqual(options.disallowedTools, settings.permissions.deny);
    assert.throws(() => attachClaudeAcpTools(rt, [{ ...approved[0], mcpName: "*" }]), /Invalid Studio tool/);
  } finally { releaseHarnessCredentials(rt); }
});

for (const kind of ["native", "docker"] as const) test(`Claude Agent ACP on ${kind} honors the signed broker and denied tools`, {
  skip: process.env.DEVSTUDIO_TEST_CLAUDE_ACP !== "1" ? "set DEVSTUDIO_TEST_CLAUDE_ACP=1 with the pinned bridge and its Docker image" : false,
  timeout: 90_000,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "studio-claude-"));
  const proof = join(dir, "proof"), workspace = join(dir, "workspace");
  mkdirSync(proof);
  mkdirSync(join(workspace, ".devstudio", "home"), { recursive: true });
  mkdirSync(join(workspace, ".devstudio", "tmp"));
  for (const source of ["tests/fixtures/claude-acp-provider.mjs", "adapters/runtime-docker/model-proxy.mjs"])
    copyFileSync(join(ROOT, source), join(proof, source.split("/").at(-1)!));
  const image = process.env.DEVSTUDIO_CLAUDE_ACP_IMAGE;
  const id = "claude-" + randomUUID().slice(0, 12);
  const docker = async (...args: string[]) => {
    const r = await run("docker", args, { timeoutMs: 30_000 });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout;
  };
  const cas = new ArtifactStore(join(dir, "artifacts"));
  const runtime = kind === "native" ? new NativeRuntimeAdapter(cas) : new DockerRuntimeAdapter(cas);
  const previousKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "proof-runner-key";
  let rt: RuntimeHandle, logs = "";
  t.after(async () => {
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
    if (kind === "docker") {
      await run("docker", ["rm", "-f", id, id + "-broker"]);
      await run("docker", ["network", "rm", id]);
    } else if (rt) await runtime.release(rt);
    if (rt) releaseHarnessCredentials(rt);
    rmSync(dir, { recursive: true, force: true });
  });
  let baseUrl: string;
  if (kind === "docker") {
    assert.ok(image, "set DEVSTUDIO_CLAUDE_ACP_IMAGE to an image with the pinned Claude bridge");
    await docker("network", "create", "--internal", id);
    await docker("run", "-d", "--name", id + "-broker", "--network", id, "-v", proof + ":/proof:ro", "--entrypoint", "node", image, "/proof/claude-acp-provider.mjs", kind);
    await docker("run", "-d", "--name", id, "--network", id, "-e", "HOME=/workspace/.devstudio/home", "-e", "TMPDIR=/workspace/.devstudio/tmp",
      "-v", workspace + ":/workspace", "--entrypoint", "sleep", image, "infinity");
    rt = { runtime: "docker", runtimeId: id, workspacePath: workspace, env: {} };
    baseUrl = "http://" + id + "-broker:8080/broker/proof";
  } else {
    const provider = spawn(process.execPath, [join(proof, "claude-acp-provider.mjs"), kind], { env: {}, stdio: ["ignore", "pipe", "inherit"] });
    t.after(() => { provider.kill(); });
    provider.stdout.on("data", chunk => { logs += chunk; });
    for (let i = 0; i < 100 && !logs.includes("ready"); i++) await delay(20);
    const port = /ready (\d+)/.exec(logs)?.[1];
    assert.ok(port, "test broker did not start");
    baseUrl = "http://127.0.0.1:" + port + "/broker/proof";
    rt = await runtime.provision({} as PhysicalRuntimePlan, workspace);
  }
  rt.modelBroker = { provider: "anthropic", connectionId: "proof", baseUrl };
  const ctx = context("", kind === "docker" ? "report" : "change");
  const staged = join(workspace, ".claude", "skills", "studio-proof", "SKILL.md");
  mkdirSync(join(staged, ".."), { recursive: true });
  writeFileSync(staged, "---\nname: studio-proof\ndescription: Studio proof test\n---\nCheck the title.\n");
  ctx.workPackage.spec.skillLock = [{ id: "studio-proof", bundleDigest: "test-lock" }] as typeof ctx.workPackage.spec.skillLock;
  let advertised: { kind?: string; skillPath?: string } | undefined;
  const acpSkills = {
    needsInventory: true, get received() { return !!advertised; },
    update(rows: any[]) { advertised = rows.find(row => row.name === "studio-proof")?._meta?.jetbrains?.air; },
    firstPrompt(brief: string) { return brief; }, read() {}, finished() {},
  };
  const adapter = claudeAcpAdapter();
  const bound = bindCredential(rt, claudeCliConfig);
  assert.ok(bound.ok, bound.detail);
  const launch = await adapter.prepare(ctx, rt);
  assert.equal(launch.env.ANTHROPIC_BASE_URL, baseUrl);
  assert.equal(launch.env.ANTHROPIC_API_KEY, "studio-model-proxy");
  assert.doesNotMatch(JSON.stringify(launch), /proof-(runner|connection)-key/);
  const execution = { agent: { harness: "claude" }, launchDescriptor: { harness: "claude", integrationId: "claude.acp", expectedVersion: "0.115.0" } } as ExecutionRequest;
  // Readiness probes the catalog first. A second list must come from the real Claude bridge in session/new.
  const tool = TOOL_REGISTRY["package.get_spec"];
  let catalogReads = 0;
  const invoked: unknown[] = [];
  const channel = kind === "native" ? await openStudioToolChannel(rt, [tool], {
    catalog() {
      catalogReads++;
      const { mcpName: name, inputSchema, outputSchema, description } = tool;
      return [{ name, inputSchema, outputSchema, description }];
    },
    invoke(name) {
      invoked.push(name);
      const structuredContent = { packageId: "WP-check", revision: 1, title: "Check", objective: "Check", type: "implementation",
        output: "change", scope: { writable: ["**"], protected: [] }, acceptance: [], dependencies: [] };
      return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
    },
    close() {},
  }) : undefined;
  if (channel) {
    t.after(() => channel.close());
    await attachStudioTools(launch, rt, "claude.acp", [tool], channel);
  }
  const request = { context: ctx, runtime: rt, launch, execution, acpSkills, studioMcp: channel?.config, studioTools: channel ? [tool] : [] };
  const handle = await adapter.start(request, runtime);
  const events: AgentEvent[] = [];
  for await (const event of adapter.events(handle)) {
    events.push(event);
    for (const req of adapter.pendingInteractions(handle)) await adapter.respondToApproval(req.id, "deny");
  }
  if (kind === "docker") logs = await docker("logs", id + "-broker");
  const evidence = logs + "\n" + events.map(e => [e.type, e.tool, e.text]).join("\n");
  assert.equal(advertised?.kind, "skill", evidence);
  assert.equal(advertised?.skillPath, kind === "native" ? realpathSync(staged) : "/workspace/.claude/skills/studio-proof/SKILL.md");
  if (channel) {
    assert.ok(catalogReads >= 2, "Claude ACP did not attach the Studio MCP server");
    assert.deepEqual(invoked, [tool.mcpName], evidence);
    assert.match(logs, /result toolu_studio executed/, evidence);
  }
  assert.match(logs, /signed Bash/, evidence);
  assert.match(logs, /result toolu_bash refused/, evidence);
  if (kind === "native") assert.match(logs, /result toolu_web refused/, evidence);
  assert.match(logs, /signed finished/, evidence);
  for (const kindExpected of kind === "native" ? ["execute", "fetch"] : ["execute"]) {
    assert.ok(events.some(e => e.type === "error" && e.tool === kindExpected && (e.data as { permissionDenied?: boolean })?.permissionDenied), evidence);
  }
  assert.equal(existsSync(join(workspace, "studio-denied-marker")), false, evidence);
  assert.equal((await adapter.inspect(handle)).state, "completed", evidence);
  assert.ok(events.some(e => e.type === "session.started" && /claude\.acp .*0\.115\.0/.test(e.text!)), evidence);
  assert.ok(events.some(e => e.text?.includes("no subagent events")), evidence);
});

test("Claude ACP selects Manual before prompting and waits for a late AIR subagent and its tools", { timeout: 8000 }, async () => {
  const rt = { runtime: "native", workspacePath: tmpdir() } as RuntimeHandle;
  createHarnessHome(rt);
  try {
    const adapter = claudeAcpAdapter();
    const ctx = context();
    const launch = await adapter.prepare(ctx, rt);
    const calls: string[] = [];
    let receive: (stream: "stdout" | "stderr", line: string) => void;
    let exited: (code: number | null) => void;
    const send = (payload: object) => receive("stdout", JSON.stringify({ jsonrpc: "2.0", ...payload }));
    const update = (sessionId: string, update: object) => send({ method: "session/update", params: { sessionId, update } });
    const fake = {
      async launch(_rt: unknown, _launch: unknown, line: typeof receive, exit: typeof exited) {
        receive = line;
        exited = exit;
        return { pid: 1, runtimeId: "fake" };
      },
      async writeInput(_rt: unknown, line: string | null) {
        if (line === null) { exited(0); return; }
        const { id, method, params } = JSON.parse(line);
        calls.push(method);
        if (method === "initialize") {
          assert.ok(params.clientCapabilities.subagents);
          assert.equal(params.clientCapabilities._meta.jetbrains.air.version, 1);
          send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
        } else if (method === "session/new") {
          assert.equal(params._meta.claudeCode.options.strictMcpConfig, true);
          assert.deepEqual(params._meta.claudeCode.options.settingSources, ["user"]);
          send({ id, result: { sessionId: "root", modes: { currentModeId: "auto", availableModes: [{ id: "default" }, { id: "auto" }] } } });
        } else if (method === "session/set_mode") {
          assert.equal(params.modeId, "default");
          send({ id, result: {} });
        } else if (method === "session/prompt") {
          send({ id, result: { stopReason: "end_turn" } });
          setTimeout(() => {
            update("root", { sessionUpdate: "subagent_spawned", subagentSessionId: "agent-1", name: "review", capabilities: {} });
            update("root", { sessionUpdate: "tool_call", toolCallId: "task-1", kind: "other", content: [{ type: "session", sessionId: "agent-1" }] });
            update("agent-1", { sessionUpdate: "tool_call", toolCallId: "read-1", kind: "read", title: "Read README" });
          }, 20);
          setTimeout(() => {
            update("agent-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Late review" } });
            update("root", { sessionUpdate: "subagent_state_update", subagentSessionId: "agent-1", state: "completed" });
          }, 650);
        } else if (method === "session/close") send({ id, result: {} });
      },
      async terminate() { exited(1); },
    };
    const handle = await adapter.start({ context: ctx, runtime: rt, launch, execution: { agent: { harness: "claude" } } as ExecutionRequest },
      fake as unknown as Parameters<typeof adapter.start>[1]);
    const observed: AgentEvent[] = [];
    for await (const event of adapter.events(handle)) observed.push(event);
    assert.deepEqual(calls, ["initialize", "session/new", "session/set_mode", "session/prompt", "session/close"]);
    for (const text of ["Late review", "Read README"]) assert.deepEqual(observed.find(e => e.text === text)?.child,
      { id: "agent-1", label: "review", parentToolCallId: "task-1" });
    assert.equal(observed.at(-1)?.type, "completed");
    assert.ok(!observed.some(e => e.text?.includes("no subagent events")));
  } finally { releaseHarnessCredentials(rt); }
});


test("Claude project discovery never opts into ambient settings for staged skills", { skip: process.platform === "win32" }, async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), "studio-skills-"));
  const rt = { runtime: "native", workspacePath } as RuntimeHandle;
  createHarnessHome(rt);
  try {
    const ctx = context();
    const sources = (inventory: boolean) => claudeSessionOptions(rt, ctx, [], inventory)._meta.claudeCode.options.settingSources;
    assert.deepEqual(sources(true), ["user"]);
    ctx.workPackage.spec.skillLock = [{ id: "test", bundleDigest: "test-lock" }] as typeof ctx.workPackage.spec.skillLock;
    assert.deepEqual(sources(false), ["user"]);
    assert.deepEqual(sources(true), ["user", "project"]);
    const root = join(workspacePath, ".claude");
    mkdirSync(root);
    for (const name of ["settings.json", "settings.local.json", "skills"]) {
      const file = join(root, name);
      if (name === "settings.json") writeFileSync(file, "{}");
      else symlinkSync("missing", file);
      await assert.rejects(claudeAcpAdapter().prepare(ctx, rt), /ambient settings or linked/);
      rmSync(file);
    }
    rmSync(root, { recursive: true });
    symlinkSync("elsewhere", root);
    await assert.rejects(claudeAcpAdapter().prepare(ctx, rt), /ambient settings or linked/);
  } finally { releaseHarnessCredentials(rt); rmSync(workspacePath, { recursive: true, force: true }); }
});
