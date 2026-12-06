import { posix, win32 } from "node:path";
import type { AgentContextBundle, AgentInteraction, HarnessExecutionRequest, RuntimeHandle } from "../../packages/contracts/index.ts";
import { matchesAny } from "../../packages/common/glob.ts";
import { claudeToolPolicy } from "../harness-claude/index.ts";
import type { JsonObject } from "../harness-common/jsonrpc.ts";

export function object(value: unknown): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonObject : {};
}
export function string(value: unknown) { return typeof value === "string" ? value : undefined; }

export interface PermissionRules {
  allowedKinds: Set<string>;
  deniedKinds: Set<string>;
  shellPrefixes: string[];
  unrestrictedShell: boolean;
  verifyCommand?: string;
  cwd: string;
  scope: AgentContextBundle["workPackage"]["spec"]["scope"];
}

/** Use the same source for the CLI's --allowedTools and the ACP policy. */
export function permissionRules(runtime: RuntimeHandle, context: AgentContextBundle): PermissionRules {
  const local = { ...runtime, runtime: runtime.executionRuntime ?? runtime.runtime };
  const flags = claudeToolPolicy(local, context);
  const readOnly = runtime.readOnlySource || context.workPackage.spec.output === "report";
  return {
    allowedKinds: new Set(readOnly ? ["read", "search", "think"] : ["read", "search", "think", "edit"]),
    deniedKinds: new Set(readOnly ? ["edit", "delete", "move", "execute", "fetch", "switch_mode", "other"] : ["fetch", "switch_mode"]),
    shellPrefixes: flags.flatMap(flag => /^Bash\((.+):\*\)$/.exec(flag)?.[1] ?? []),
    unrestrictedShell: flags.includes("Bash"),
    verifyCommand: context.workPackage.spec.verifyCommand?.trim(),
    cwd: runtime.workdir ?? (local.runtime === "docker" ? "/workspace" : runtime.workspacePath),
    scope: context.workPackage.spec.scope,
  };
}

function safeShell(command: string, rules: PermissionRules) {
  // Never interpret shell syntax. Actions with arguments which select executable code, a
  // config file, or an output destination require a more specific trusted verification command.
  if (!/^[A-Za-z0-9_./:=+-]+(?: +[A-Za-z0-9_./:=+-]+)*$/.test(command)) return false;
  const prefix = rules.shellPrefixes.find(p => command === p || command.startsWith(p + " "));
  if (!prefix) return false;
  if (command === prefix || command === rules.verifyCommand) return true;
  const args = command.slice(prefix.length).trim().split(/ +/);
  return args.every(arg => ["--silent", "-s", "--short", "--porcelain", "--stat", "--name-only", "--oneline", "-l", "-a", "-la", "-w", "-c"].includes(arg) &&
    !["node", "python", "python3"].includes(prefix)) &&
    /^(ls|wc|git (status|diff|log|show)|npm test|pnpm test|yarn test)$/.test(prefix);
}

export function permissionDecision(tool: JsonObject, rules: PermissionRules, interactive: boolean) {
  const kind = string(tool.kind) ?? "other";
  const raw = object(tool.rawInput);
  const command = string(raw.command);
  const locationValues = Array.isArray(tool.locations) ? tool.locations.map(item => object(item).path) : [];
  const paths = [...new Set([...locationValues, raw.path, raw.file_path, raw.filepath, raw.filePath, raw.source, raw.destination]
    .filter((item): item is string => typeof item === "string"))];
  type Outcome = "allow_once" | "reject_once" | "ask";
  const decision = (outcome: Outcome, rule: string) => ({ outcome, rule, command, paths, kind });
  if (!tool.kind) return decision("reject_once", "tool kind unavailable");
  if (kind !== "execute" && command !== undefined) return decision("reject_once", "shell input conflicts with tool kind");
  if (rules.deniedKinds.has(kind)) return decision("reject_once", `denied kind: ${kind}`);
  if (kind === "execute") {
    if (rules.unrestrictedShell) return decision("allow_once", "isolated shell");
    if (!command || !safeShell(command, rules)) return decision("reject_once", "outside native shell allowlist");
    return decision("allow_once", "native shell allowlist");
  }
  if (["edit", "move", "delete"].includes(kind)) {
    const path = win32.isAbsolute(rules.cwd) && !posix.isAbsolute(rules.cwd) ? win32 : posix;
    if (!paths.length || paths.some(value => {
      const relative = path.relative(rules.cwd, path.resolve(rules.cwd, value)).split(path.sep).join("/");
      return !relative || path.isAbsolute(relative) || relative.split("/").some(p => ["..", ".git", ".devstudio"].includes(p))
        || !matchesAny(relative, rules.scope.writable) || matchesAny(relative, rules.scope.protected);
    })) return decision("reject_once", "outside writable scope or missing path");
  }
  if (rules.allowedKinds.has(kind)) return decision("allow_once", `allowed kind: ${kind}`);
  return decision(interactive ? "ask" : "reject_once", interactive ? "requires human approval" : NO_APPROVER);
}

export const NO_APPROVER = "no one can answer";

/**
 * Whether a person can answer an approval card for this run. It follows the same signals as the rest of Studio: the
 * harness must declare `supports.approvals` (Governance: "when off, anything not pre-approved is refused"), and a
 * read-only review never asks, as Codex App Server runs reviews with `approvalPolicy: "never"`.
 */
export function canAnswer(req: HarnessExecutionRequest, supportsApprovals: boolean) {
  return supportsApprovals && !req.runtime.readOnlySource && req.context.workPackage.spec.output !== "report";
}

export function approvalCard(id: string, tool: JsonObject, decision: ReturnType<typeof permissionDecision>): AgentInteraction {
  return { id, kind: "approval", reason: string(tool.title) ?? decision.kind,
    ...(decision.paths.length ? { tool: "file-change", paths: decision.paths } : { tool: "command", command: decision.command ?? string(tool.title) }) };
}

export function onceOption(options: unknown, kind: "allow_once" | "reject_once") {
  if (Array.isArray(options)) {
    const optionId = string(object(options.find(o => object(o).kind === kind)).optionId);
    if (optionId && options.filter(o => object(o).optionId === optionId).length === 1) return { outcome: "selected", optionId };
  }
  return { outcome: "cancelled" };
}
