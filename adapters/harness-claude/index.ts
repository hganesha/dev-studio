import { CliHarnessAdapter, tryJson } from "../harness-common/base.ts";
import { nowIso } from "../../packages/common/canonical.ts";
import type { AgentEvent } from "../../packages/contracts/index.ts";

/** Claude Code adapter (HAR-03). Preferred: Agent SDK. Active fallback: streaming CLI (stream-json). */
export const claudeAdapter = () => new CliHarnessAdapter({
  id: "claude", binary: "claude", versionArgs: ["--version"],
  capabilities: {
    integration: { preferred: "Claude Agent SDK", fallback: "Streaming CLI (claude -p --output-format stream-json)" },
    session: "Session", eventTransport: "SDK stream / stream-json", permissions: "Permissions / hooks", context: "Instructions / skills (CLAUDE.md)",
    modelSelection: "Supported Claude models", customTools: "SDK / MCP",
    supports: { steer: false, resume: true, approvals: false, cancel: true, structuredEvents: true, mcp: true },
  },
  credentialEnv: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"], credentialFiles: [".claude/.credentials.json"],
  buildArgs: (prompt) => ["-p", prompt, "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits"],
  sessionRef: (e) => (e.data as any)?.session_id,
  normalize(line): AgentEvent[] {
    const j = tryJson(line); const at = nowIso();
    if (!j) return [{ type: "raw", at, text: line }];
    if (j.type === "system" && j.subtype === "init") return [{ type: "message", at, text: `session ${j.session_id} (${j.model ?? "model"})`, data: { session_id: j.session_id } }];
    if (j.type === "assistant") return (j.message?.content ?? []).map((c: any): AgentEvent => c.type === "tool_use" ? { type: "tool.started", at, tool: c.name, text: JSON.stringify(c.input).slice(0, 200) } : { type: "message", at, text: c.text ?? "" });
    if (j.type === "user") return (j.message?.content ?? []).filter((c: any) => c.type === "tool_result").map((): AgentEvent => ({ type: "tool.completed", at, tool: "tool_result" }));
    if (j.type === "result") return [{ type: j.is_error ? "error" : "message", at, text: `result: ${j.subtype} (${j.num_turns ?? "?"} turns)`, data: { cost: j.total_cost_usd } }];
    return [{ type: "raw", at, text: j.type, data: j }];
  },
});
