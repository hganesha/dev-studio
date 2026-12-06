import { credentialVariables } from "../harness-common/credentials.ts";
import { CliHarnessAdapter, type CliHarnessConfig, HEADLESS_NOTE, tryJson } from "../harness-common/base.ts";
import { nowIso } from "../../packages/common/canonical.ts";
import type { AgentContextBundle, AgentEvent, RuntimeHandle, LaunchSpec, ToolDefinition } from "../../packages/contracts/index.ts";

const FILE_TOOLS = ["Read", "Glob", "Grep", "Edit", "MultiEdit", "Write"];
const WEB_TOOLS = ["WebFetch", "WebSearch"];
/**
 * Inspection a coding agent needs in any workspace. cat, head and tail are left out because Claude Code already
 * auto-approves its read-only commands; file creation goes through the Write tool. Verified against claude 2.1 with
 * these exact flags: a shell redirect to a path outside the working directory is refused ("needs approval"), so the
 * agent cannot write outside its checkout through the shell. What the allowlist cannot constrain is what the permitted
 * verification command itself does: `npm test` runs project code with the user's privileges. Containing that needs an
 * OS sandbox or Docker, which is why Docker gets the broader shell and native stays trusted-local.
 */
const SAFE_SHELL = ["ls", "pwd", "wc", "git status", "git diff", "git log", "git show"];
/** Commands whose second word selects the action, so the rule keeps both ("npm test", "go test", "./gradlew test"). */
const TWO_WORD = new Set(["npm", "npx", "pnpm", "yarn", "python", "python3", "pip", "mvn", "gradle", "./gradlew", "go", "cargo", "dotnet", "swift", "node", "make", "uv", "pytest"]);

/** `cd x && npm test --silent | tail` → ["npm test", "tail"]. Shell builtins that only move around are dropped. */
export function commandPrefixes(command?: string): string[] {
  const out = new Set<string>();
  // a step over several repositories checks each in a subshell: (cd 'api' && npm test) && (cd 'web' && npm test)
  for (const part of (command ?? "").replace(/[(){}]/g, " ").split(/&&|\|\||;|\|/)) {
    const words = part.trim().split(/\s+/).filter(Boolean);
    if (!words.length || ["cd", "export", "set", "env"].includes(words[0])) continue;
    const second = words[1] && !words[1].startsWith("-") ? words[1] : undefined;
    out.add(TWO_WORD.has(words[0]) && second ? `${words[0]} ${second}` : words[0]);
  }
  return [...out];
}

/**
 * Tool policy by trust boundary. Headless `claude -p` cannot ask a person, so anything not pre-approved is silently
 * refused; with only acceptEdits the agent could not run its own tests. Docker is the isolation boundary, so the agent
 * gets a full shell there. A native run shares the developer's machine, so the shell is limited to the package's own
 * verification commands plus read-only inspection, and web tools are denied. Review packages stay read-only as before.
 */
export function claudeToolPolicy(runtime?: RuntimeHandle, context?: AgentContextBundle): string[] {
  const spec = context?.workPackage.spec;
  if (spec?.output === "report") return ["--permission-mode", "acceptEdits"];
  const allowed = runtime?.runtime === "docker"
    ? [...FILE_TOOLS, "Bash"]
    : [...FILE_TOOLS, ...[...SAFE_SHELL, ...commandPrefixes(spec?.verifyCommand)].map((c) => `Bash(${c}:*)`)];
  return ["--permission-mode", "acceptEdits", "--allowedTools", ...allowed, "--disallowedTools", ...WEB_TOOLS];
}

/** `--model` and `--effort` from the attempt's model tier (claude 2.x: effort is low, medium, high, xhigh or max). */
export function claudeTierArgs(context?: AgentContextBundle): string[] {
  const { model, effort } = context?.workPackage.spec.execution ?? {};
  return [...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])];
}

/** Claude exposes MCP punctuation as underscores in its tool permission identifiers. */
export function claudeStudioToolNames(tools: readonly ToolDefinition[]) {
  return tools.map(tool => {
    if (!/^[a-zA-Z0-9_.-]+$/.test(tool.mcpName)) throw Error("Invalid Studio tool name for Claude permissions");
    return "mcp__studio__" + tool.mcpName.replaceAll(".", "_");
  });
}

export function attachClaudeTools(launch: LaunchSpec, configPath: string, tools: readonly ToolDefinition[]) {
  const config = launch.args.indexOf("--mcp-config", 2);
  if (config < 0 || !launch.args.includes("--strict-mcp-config")) throw new Error("Claude requires strict MCP configuration");
  launch.args[config + 1] = configPath;
  const index = launch.args.indexOf("--allowedTools", 2);
  const names = claudeStudioToolNames(tools);
  if (index >= 0) launch.args.splice(index + 1, 0, ...names);
  else launch.args.push("--allowedTools", ...names);
}

/** Claude Code adapter (HAR-03). Runs the streaming CLI (stream-json). */
export const claudeCliConfig: CliHarnessConfig = {
  id: "claude", binary: "claude", versionArgs: ["--version"],
  declaredSurfaces: ["mcp", "skills", "subagents"],
  capabilities: {
    integration: { preferred: "claude.cli", fallback: null },
    session: "Session", eventTransport: "SDK stream / stream-json", permissions: "Permissions / hooks", context: "Instructions / skills (CLAUDE.md)",
    modelSelection: "Supported Claude models", customTools: "SDK / MCP",
    limitations: [HEADLESS_NOTE, "Shell access is limited to the package's verification command and read-only inspection on native runs; web tools are denied."],
    supports: { steer: false, resume: false, approvals: false, cancel: true, structuredEvents: true, mcp: false },
  },
  credentialEnv: credentialVariables.claude, credentialFiles: [".claude/.credentials.json"],
  buildArgs: (prompt, _cwd, runtime, context) => ["-p", prompt, "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: {} }), ...claudeTierArgs(context), ...claudeToolPolicy(runtime, context)],
  sessionRef: (e) => (e.data as any)?.session_id,
  normalize(line): AgentEvent[] {
    const j = tryJson(line); const at = nowIso();
    if (!j) return [{ type: "raw", at, text: line }];
    if (j.type === "system" && j.subtype === "init") return [{ type: "message", at, text: `session ${j.session_id} (${j.model ?? "model"})`, data: { session_id: j.session_id } }];
    if (j.type === "assistant") return (j.message?.content ?? []).map((c: any): AgentEvent => c.type === "tool_use" ? { type: "tool.started", at, tool: c.name, text: String(c.name).startsWith("mcp__studio__") ? "Studio tool request" : JSON.stringify(c.input).slice(0, 200) } : { type: "message", at, text: c.text ?? "" });
    if (j.type === "user") return (j.message?.content ?? []).filter((c: any) => c.type === "tool_result").map((): AgentEvent => ({ type: "tool.completed", at, tool: "tool_result" }));
    if (j.type === "result") return [{ type: j.is_error ? "error" : "message", at, text: `result: ${j.subtype} (${j.num_turns ?? "?"} turns)`, data: { cost: j.total_cost_usd } }];
    return [{ type: "raw", at, text: j.type, data: j }];
  },
};
export const claudeAdapter = () => new CliHarnessAdapter(claudeCliConfig);
