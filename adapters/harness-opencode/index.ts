import { credentialVariables } from "../harness-common/credentials.ts";
import { CliHarnessAdapter, HEADLESS_NOTE, tryJson, type CliHarnessConfig } from "../harness-common/base.ts";
import { nowIso } from "../../packages/common/canonical.ts";
import type { AgentContextBundle, AgentEvent } from "../../packages/contracts/index.ts";

export const openCodeModel = (context?: AgentContextBundle) => process.env.DEVSTUDIO_OPENCODE_MODEL || context?.workPackage.spec.execution.model;

export const openCodeCliConfig: CliHarnessConfig = {
  id: "opencode", binary: "opencode", versionArgs: ["--version"],
  declaredSurfaces: ["mcp", "acp", "skills", "subagents"],
  capabilities: {
    integration: { preferred: "opencode.cli", fallback: null },
    session: "Session", eventTransport: "SDK / event stream", permissions: "Permission rules", context: "Agents / config (AGENTS.md)",
    modelSelection: "Multiple providers", customTools: "Plugins / MCP",
    limitations: [HEADLESS_NOTE],
    supports: { steer: false, resume: false, approvals: false, cancel: true, structuredEvents: true, mcp: false },
  },
  credentialEnv: credentialVariables.opencode, credentialFiles: [".local/share/opencode/auth.json"],
  buildArgs(prompt, _cwd, _runtime, context) {
    const model = openCodeModel(context);
    return ["run", "--format", "json", ...(model ? ["--model", model] : []), prompt];
  },
  normalize(line): AgentEvent[] {
    const j = tryJson(line); const at = nowIso();
    if (!j) return [{ type: "message", at, text: line }];
    const t = String(j.type ?? "");
    if (t.includes("tool") || j.part?.type === "tool") return [{ type: j.part?.state?.status === "completed" ? "tool.completed" : "tool.started", at, tool: j.part?.tool ?? "tool", data: j }];
    if (t === "text") return [{ type: "message", at, text: j.part?.text ?? "", data: j }];
    if (t === "error") return [{ type: "error", at, text: j.error?.message ?? "error", data: j }];
    return [{ type: "raw", at, text: t, data: j }];
  },
};

export const opencodeAdapter = () => new CliHarnessAdapter(openCodeCliConfig);
