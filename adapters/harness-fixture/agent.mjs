#!/usr/bin/env node
// Deterministic conformance agent. Reads .devstudio/context.json, emits JSONL AgentEvents, edits files.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

const emit = (e) => process.stdout.write(JSON.stringify(e) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ctx = JSON.parse(readFileSync(".devstudio/context.json", "utf8"));
const wp = ctx.workPackage;
const fx = wp.spec.execution.fixture ?? {};
const delay = fx.stepDelayMs ?? 600;
let steerSeen = 0;
const checkSteer = () => {
  const p = ".devstudio/steer.jsonl"; if (!existsSync(p)) return;
  const lines = readFileSync(p, "utf8").split("\n").filter(Boolean);
  for (const l of lines.slice(steerSeen)) emit({ type: "message", text: `received steering: ${JSON.parse(l).instruction}` });
  steerSeen = lines.length;
};
process.on("SIGTERM", () => { emit({ type: "message", text: "cancellation acknowledged" }); process.exit(143); });

// argv: [node, agent.mjs, <launch prompt>, ...flags]; the model tier flags come after the prompt
const flag = (name) => {
  for (let i = 3; i < process.argv.length; i += 2) if (process.argv[i] === name) return process.argv[i + 1];
};
const model = flag("--model"), effort = flag("--effort");
emit({ type: "message", text: `fixture session (model ${model ?? "default"}${effort ? `, effort ${effort}` : ""})` });
// Only the controller supplies this flag, after probing the native attempt's private channel.
const mcpConfig = flag("--studio-mcp-config");
if (mcpConfig) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const config = JSON.parse(readFileSync(mcpConfig, "utf8"));
  const client = new Client({ name: "devstudio-fixture", version: "1.0.0" });
  try {
    await client.connect(new StdioClientTransport({ ...config.mcpServers.studio, stderr: "ignore" }));
    const { tools } = await client.listTools();
    for (const tool of tools) {
      const result = await client.callTool({ name: tool.name, arguments: {} });
      if (result.isError) throw new Error("Studio tool call refused");
    }
    emit({ type: "message", text: "Discovered and called Studio tools: " + tools.map(t => t.name).join(", ") });
  } finally {
    await client.close();
  }
}
emit({ type: "message", text: `fixture agent starting ${wp.metadata.id}: ${wp.spec.title}` });
await sleep(delay);
emit({ type: "tool.started", tool: "read", text: "AGENTS.md / repository layout" });
const top = readdirSync(".").filter((f) => !f.startsWith(".")).slice(0, 12);
emit({ type: "tool.completed", tool: "read", text: top.join(", ") });
await sleep(delay); checkSteer();

if (fx.requestExpansion && !existsSync(".devstudio/expansion-granted")) {
  emit({ type: "environment.expansion.requested", text: `missing capability ${fx.requestExpansion}`, data: { capability: fx.requestExpansion, reason: fx.expansionReason ?? "tests require it" } });
  for (let i = 0; i < 40 && !existsSync(".devstudio/expansion-granted"); i++) await sleep(250);
  emit({ type: "message", text: existsSync(".devstudio/expansion-granted") ? "environment revision applied; continuing" : "expansion not granted; continuing with reduced scope" });
}
if (fx.hangSeconds && !ctx.priorCheckpointRef) { emit({ type: "message", text: `simulating hang for ${fx.hangSeconds}s` }); await sleep(fx.hangSeconds * 1000); }

const done = existsSync(".devstudio/context.json") && ctx.priorCheckpointRef ? (fx.edits ?? []).filter((e) => existsSync(e.path)).map((e) => e.path) : [];
for (const edit of fx.edits ?? []) {
  if (done.includes(edit.path) && !edit.append) { emit({ type: "message", text: `already completed in prior attempt: ${edit.path}` }); continue; }
  emit({ type: "tool.started", tool: "edit", text: edit.path });
  mkdirSync(dirname(edit.path) || ".", { recursive: true });
  writeFileSync(edit.path, edit.append && existsSync(edit.path) ? readFileSync(edit.path, "utf8") + edit.content : edit.content);
  await sleep(delay);
  emit({ type: "tool.completed", tool: "edit", text: `wrote ${edit.path} (${edit.content.length} bytes)` });
  checkSteer();
  if (fx.crashAfterFirstEdit && !ctx.priorCheckpointRef) { emit({ type: "error", text: "simulated agent crash" }); process.exit(3); }
}
// conformance check of what the agent was given: the launch prompt (argv) and TASK.md as this runner sees them
if (fx.recordPrompt?.prompt) writeFileSync(fx.recordPrompt.prompt, process.argv[2] ?? "");
if (fx.recordPrompt?.task) writeFileSync(fx.recordPrompt.task, readFileSync(".devstudio/TASK.md", "utf8"));
if (fx.violateScope) { writeFileSync(fx.violateScope, "// out of scope\n"); emit({ type: "tool.completed", tool: "edit", text: `wrote ${fx.violateScope}` }); }
if (fx.report) writeFileSync(".devstudio/findings.json", JSON.stringify(fx.report));
if (wp.spec.verifyCommand) { emit({ type: "tool.started", tool: "shell", text: wp.spec.verifyCommand }); await sleep(delay); emit({ type: "tool.completed", tool: "shell", text: `${wp.spec.verifyCommand} (agent-reported; independent verification follows)` }); }
checkSteer();
emit({ type: "message", text: "work package complete (agent assertion — requires evidence)" });
process.exit(fx.exitCode ?? 0);
