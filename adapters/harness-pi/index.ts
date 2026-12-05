import { CliHarnessAdapter, HEADLESS_NOTE, tryJson } from "../harness-common/base.ts";
import { nowIso } from "../../packages/common/canonical.ts";
import type { AgentEvent } from "../../packages/contracts/index.ts";

/** Native Pi adapter (HAR-05). Preferred: Pi SDK / RPC mode. Active fallback: `pi --mode json -p`. */
export const piAdapter = () => new CliHarnessAdapter({
  id: "pi", binary: "pi", versionArgs: ["--version"],
  capabilities: {
    integration: { preferred: "Pi SDK / RPC", fallback: "CLI (pi --mode json -p)" },
    session: "Session", eventTransport: "Native events", permissions: "Tool policies", context: "Skills / extensions",
    modelSelection: "Multiple providers", customTools: "Native tools / extensions",
    limitations: [HEADLESS_NOTE],
    supports: { steer: false, resume: false, approvals: false, cancel: true, structuredEvents: true, mcp: false },
  },
  credentialEnv: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"], credentialFiles: [".pi/agent/auth.json"],
  buildArgs: (prompt) => ["--mode", "json", "-p", prompt],
  normalize(line): AgentEvent[] {
    const j = tryJson(line); const at = nowIso();
    if (!j) return [{ type: "raw", at, text: line }];
    if (j.type === "tool_execution_start") return [{ type: "tool.started", at, tool: j.toolName, data: j }];
    if (j.type === "tool_execution_end") return [{ type: "tool.completed", at, tool: j.toolName, data: j }];
    if (j.type === "message_end" && j.message?.role === "assistant") return [{ type: "message", at, text: (j.message.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("") }];
    if (j.type === "agent_end") return [{ type: "message", at, text: "agent finished" }];
    return [{ type: "raw", at, text: j.type, data: j }];
  },
});
