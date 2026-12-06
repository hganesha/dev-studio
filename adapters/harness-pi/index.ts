import { credentialVariables } from "../harness-common/credentials.ts";
import { CliHarnessAdapter, type CliHarnessConfig, HEADLESS_NOTE, tryJson } from "../harness-common/base.ts";
import { nowIso } from "../../packages/common/canonical.ts";
import type { AgentContextBundle, AgentEvent } from "../../packages/contracts/index.ts";

/** `--model <pattern>` and `--thinking <level>` from the attempt's model tier (pi: off, minimal, low, medium, high, xhigh, max). */
export function piTierArgs(context?: AgentContextBundle): string[] {
  const { model, effort } = context?.workPackage.spec.execution ?? {};
  return [...(model ? ["--model", model] : []), ...(effort ? ["--thinking", effort] : [])];
}

/** Native Pi adapter (HAR-05). Preferred: Pi SDK / RPC mode. Active fallback: `pi --mode json -p`. */
export const piCliConfig: CliHarnessConfig = {
  id: "pi", binary: "pi", versionArgs: ["--version"],
  declaredSurfaces: ["skills"],
  capabilities: {
    integration: { preferred: "pi.cli", fallback: null },
    session: "Session", eventTransport: "Native events", permissions: "Tool policies", context: "Skills / extensions",
    modelSelection: "Multiple providers", customTools: "Native tools / extensions",
    limitations: [HEADLESS_NOTE],
    supports: { steer: false, resume: false, approvals: false, cancel: true, structuredEvents: true, mcp: false },
  },
  credentialEnv: credentialVariables.pi, credentialFiles: [".pi/agent/auth.json"],
  buildArgs: (prompt, _cwd, _runtime, context) => ["--mode", "json", ...piTierArgs(context), "-p", prompt],
  normalize(line): AgentEvent[] {
    const j = tryJson(line); const at = nowIso();
    if (!j) return [{ type: "raw", at, text: line }];
    if (j.type === "tool_execution_start") return [{ type: "tool.started", at, tool: j.toolName, data: j }];
    if (j.type === "tool_execution_end") return [{ type: "tool.completed", at, tool: j.toolName, data: j }];
    if (j.type === "message_end" && j.message?.role === "assistant") return [{ type: "message", at, text: (j.message.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("") }];
    if (j.type === "agent_end") return [{ type: "message", at, text: "agent finished" }];
    return [{ type: "raw", at, text: j.type, data: j }];
  },
};
export const piAdapter = () => new CliHarnessAdapter(piCliConfig);
