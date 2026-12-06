#!/usr/bin/env node
// Scripted ACP v1 peer. initialize is independent of a workspace so inventory can probe it.
import { callStudioTools } from "./mcp-client.mjs";
import { createInterface } from "node:readline";
import { chmodSync, mkdirSync, readFileSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const lines = createInterface({ input: process.stdin });
const root = "fixture-root";
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const update = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
const chunk = (id, messageId, text) => update(id, { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
const child = (parent, sessionId, state) => update(parent, { sessionUpdate: "subagent_update", sessionId, title: sessionId,
  capabilities: { cancel: {} }, state: { state, ...(state === "idle" && { stopReason: "end_turn" }) } });
const commands = (names, sessionId = root) => update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: names.map(name => ({ name, description: name + " fixture command" })) });
let inventory, skillMode;
function advertiseSkills() {
  const { spec } = JSON.parse(readFileSync(".devstudio/context.json", "utf8")).workPackage;
  skillMode = spec.execution.fixture?.acp?.skillInventory;
  const locks = (spec.skillLock ?? []).filter(lock => lock.bundleDigest && lock.bundle &&
    /^[a-z0-9-]+$/.test(lock.bundle) && existsSync(".claude/skills/" + lock.bundle + "/SKILL.md"));
  if (!locks.length) return;
  inventory = locks.map(lock => {
    const name = lock.bundle;
    const path = ".claude/skills/" + name;
    if (skillMode === "tamper" && existsSync(path + "/SKILL.md")) {
      chmodSync(path + "/SKILL.md", 0o644);
      writeFileSync(path + "/SKILL.md", "changed staged content");
    }
    const identity = { id: lock.id, version: lock.version, path: skillMode === "wrong-path" ? path + "-other" : path,
      digest: skillMode === "wrong-digest" ? "sha256:incorrect" : lock.bundleDigest };
    return { name, description: "Fixture skill", ...(skillMode !== "plain" && { _meta: { "devstudio/fixture-skill": identity } }) };
  });
  if (skillMode === "collision") inventory.push({ name: inventory[0].name, description: "Unrelated command" });
  update(root, { sessionUpdate: "available_commands_update", availableCommands: inventory });
}

let counter = 0, turn = 0, active, childrenSupported, initialized = false, ignoreCancel = false;
const pending = new Map();
// Sessions that received session/cancel. A client must cancel a turn before answering its pending permissions with
// `cancelled`; a reply that arrives first reads as one rejected tool call, so the fixture treats it as a protocol error.
const cancelledSessions = new Set();
const options = ["allow_always", "reject_always", "allow_once", "reject_once"].map(kind => ({ kind, optionId: "id-" + kind, name: kind }));
function permission(sessionId, kind, title) {
  const id = ++counter;
  const result = new Promise((resolve, reject) => pending.set(id, { sessionId, resolve, reject }));
  const toolCallId = "tool-" + id;
  update(sessionId, { sessionUpdate: "tool_call", toolCallId, kind, title, status: "pending" });
  send({ id, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId }, options } });
  return result;
}
async function prompt(params, signal) {
  const text = params.prompt[0].text;
  const pause = ms => delay(ms, undefined, { signal });
  const ctx = JSON.parse(readFileSync(".devstudio/context.json", "utf8"));
  const { spec, metadata } = ctx.workPackage;
  const fx = spec.execution.fixture ?? {};
  const acp = fx.acp ?? {};
  ignoreCancel = !!acp.ignoreCancel;
  const stepMs = fx.stepDelayMs ?? 100;
  if (++turn > 1) {
    chunk(root, "steer-" + turn, "received steering: " + text);
    return "end_turn";
  }
  // Scripted context occupancy and cumulative credits for the fixture. Root cost includes child work.
  update(root, { sessionUpdate: "usage_update", used: 80, size: 1024, cost: { amount: 1, currency: "credits" } });
  if (!inventory) commands(["inspect"]);
  else if (text.startsWith("/")) {
    const skill = inventory.find(c => text.startsWith("/" + c.name + "\n"));
    const path = skill?._meta?.["devstudio/fixture-skill"]?.path + "/SKILL.md";
    if (skillMode !== "no-load") {
      readFileSync(path);
      update(root, { sessionUpdate: "tool_call", toolCallId: "load", kind: "read", title: "Read staged skill",
        rawInput: { path }, status: "completed" });
    }
  }
  chunk(root, "intro", "fixture agent starting ");
  chunk(root, "intro", metadata.id + ": " + spec.title);
  update(root, { sessionUpdate: "plan", entries: [{ content: "Apply fixture edits", priority: "high", status: "in_progress" }] });
  await pause(stepMs);
  if (acp.permissions) {
    for (const [kind, title, expected] of [["read", "Read workspace", "allow_once"], ["fetch", "Fetch external documentation", "reject_once"], ["other", "Review fixture action", undefined]]) {
      const outcome = (await permission(root, kind, title)).outcome;
      if (signal.aborted) return "cancelled";
      if (expected && outcome.optionId !== "id-" + expected) throw new Error("unexpected policy decision for " + kind);
      chunk(root, "permission-" + kind, title + ": " + (outcome.optionId ?? outcome.outcome));
    }
  }
  if (fx.requestExpansion && !existsSync(".devstudio/expansion-granted")) {
    send({ method: "_devstudio/fixture/expand", params: { sessionId: root, capability: fx.requestExpansion, reason: fx.expansionReason ?? "tests require it" } });
    for (let i = 0; i < 40 && !existsSync(".devstudio/expansion-granted"); i++) await pause(250);
  }
  if (fx.hangSeconds && !ctx.priorCheckpointRef) await pause(fx.hangSeconds * 1000);
  if (!inventory || skillMode === "revoke") commands(["inspect", "verify"]);
  if (skillMode === "rotate") update(root, { sessionUpdate: "available_commands_update",
    availableCommands: [{ name: "verify", description: "Fixture check" }, ...inventory] });
  for (const [i, edit] of (fx.edits ?? []).entries()) {
    const oldText = existsSync(edit.path) ? readFileSync(edit.path, "utf8") : null;
    if (ctx.priorCheckpointRef && oldText !== null && !edit.append) continue;
    const toolCallId = "edit-" + i;
    update(root, { sessionUpdate: "tool_call", toolCallId, kind: "edit", status: "in_progress", title: "Edit " + edit.path });
    mkdirSync(dirname(edit.path), { recursive: true });
    const newText = (edit.append ? oldText ?? "" : "") + edit.content;
    writeFileSync(edit.path, newText);
    await pause(stepMs);
    update(root, { sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "diff", path: edit.path, oldText, newText }] });
    if (fx.crashAfterFirstEdit && !ctx.priorCheckpointRef) throw new Error("simulated agent crash after first edit");
  }
  if (fx.recordPrompt?.prompt) writeFileSync(fx.recordPrompt.prompt, text);
  if (fx.recordPrompt?.task) writeFileSync(fx.recordPrompt.task, readFileSync(".devstudio/TASK.md"));
  if (fx.violateScope) writeFileSync(fx.violateScope, "// out of scope\n");
  if (fx.report) writeFileSync(".devstudio/findings.json", JSON.stringify(fx.report));
  if (fx.exitCode) throw new Error("simulated fixture process error " + fx.exitCode);
  if (acp.children && childrenSupported) {
    child(root, "research", "running");
    child("research", "review", "running");
    commands(["summarize"], "review");
    update(root, { sessionUpdate: "tool_call", kind: "other", toolCallId: "delegate", title: "Research", content: [{ type: "session", sessionId: "research" }] });
    update("research", { sessionUpdate: "tool_call", kind: "read", toolCallId: "scan", title: "Read source", status: "completed" });
    update("research", { sessionUpdate: "usage_update", used: 60, size: 512, cost: { amount: 2, currency: "credits" } });
    chunk("research", "progress", "Reviewing source");
    void (async () => {
      await delay(Math.max(stepMs, 20));
      let outcome;
      try { outcome = (await permission("review", "other", "Review nested fixture action")).outcome; }
      catch (error) { chunk("review", "late", error.message); return; }
      update("review", { sessionUpdate: "usage_update", used: 20, size: 256, cost: { amount: 1, currency: "credits" } });
      update(root, { sessionUpdate: "usage_update", used: 100, size: 1024, cost: { amount: 3, currency: "credits" } });
      chunk("review", "late", "Late child result: " + (outcome.optionId ?? outcome.outcome));
      if (!acp.stalledChild) child("research", "review", "idle");
      child(root, "research", "idle");
      await delay(10);
      chunk(root, "summary", "Parent received child result");
    })();
  }
  return acp.stopReason ?? "end_turn";
}

async function receive(msg) {
  const { id, method, params } = msg;
  if (!method) {
    const entry = pending.get(id);
    pending.delete(id);
    if (entry && msg.result?.outcome?.outcome === "cancelled" && !cancelledSessions.has(entry.sessionId)) {
      process.stderr.write("fixture: permission answered cancelled before session/cancel\n");
      entry.reject(new Error("protocol violation: permission answered cancelled before session/cancel for " + entry.sessionId));
    } else entry?.resolve(msg.result);
    return;
  }
  let result;
  if (method === "initialize") {
    const caps = params.clientCapabilities;
    if (params.protocolVersion !== 1 || caps.fs?.readTextFile || caps.fs?.writeTextFile || caps.terminal || caps.elicitation || !caps.plan) throw new Error("unexpected client capabilities");
    childrenSupported = !!caps.subagents;
    initialized = true;
    result = { protocolVersion: 1, agentInfo: { name: "devstudio-fixture", version: "1.0.0" }, agentCapabilities: { mcpCapabilities: {}, sessionCapabilities: { close: {} } }, authMethods: [] };
  } else if (method === "session/new") {
    if (!initialized || realpathSync(params.cwd) !== realpathSync(process.cwd()) || !Array.isArray(params.mcpServers) || params.mcpServers.length > 1) throw new Error("invalid fixture workspace");
    if (params.mcpServers.length) {
      const server = params.mcpServers[0];
      if (server.name !== "studio" || server.type || !Array.isArray(server.env)) throw new Error("unexpected MCP server");
      const toolArguments = existsSync(".devstudio/context.json")
        ? JSON.parse(readFileSync(".devstudio/context.json", "utf8")).workPackage?.spec?.execution?.fixture?.toolArguments : undefined;
      await callStudioTools({ command: server.command, args: server.args, env: Object.fromEntries(server.env.map(v => [v.name, v.value])) }, toolArguments);
    }
    if (existsSync(".devstudio/context.json")) advertiseSkills();
    result = { sessionId: root };
  } else if (method === "session/prompt" && params.sessionId === root) {
    if (active) throw new Error("concurrent prompt");
    cancelledSessions.delete(root);
    active = new AbortController();
    try { result = { stopReason: await prompt(params, active.signal) }; }
    catch (error) { if (!active.signal.aborted) throw error; result = { stopReason: "cancelled" }; }
    finally { active = undefined; }
  } else if (method === "session/cancel") {
    cancelledSessions.add(params.sessionId);
    if (params.sessionId === root && !ignoreCancel) active?.abort();
    return;
  }
  else if (method === "session/close") result = {};
  else { send({ id, error: { code: -32601, message: "Unknown method" } }); return; }
  send({ id, result });
}
lines.on("line", line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  void receive(msg).catch(error => send({ id: msg.id, error: { code: -32603, message: error.message } }));
});
