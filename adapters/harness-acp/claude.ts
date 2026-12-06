import { lstatSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentContextBundle, RuntimeHandle, ToolDefinition } from "../../packages/contracts/index.ts";
import { claudeStudioToolNames, claudeToolPolicy } from "../harness-claude/index.ts";
import { harnessHome } from "../harness-common/credentials.ts";

export function claudePermissions(runtime: RuntimeHandle, context: AgentContextBundle) {
  const flags = claudeToolPolicy({ ...runtime, runtime: runtime.executionRuntime ?? runtime.runtime }, context);
  const review = runtime.readOnlySource || context.workPackage.spec.output === "report";
  const denyIndex = flags.indexOf("--disallowedTools");
  return {
    defaultMode: review ? "plan" : "default",
    allow: review ? ["Read", "Glob", "Grep"] : flags.slice(flags.indexOf("--allowedTools") + 1, denyIndex),
    deny: review ? ["Edit", "MultiEdit", "Write", "Bash", "WebFetch", "WebSearch"] : flags.slice(denyIndex + 1),
    disableBypassPermissionsMode: "disable", disableAutoMode: "disable",
  };
}

const hasLockedBundle = (ctx: AgentContextBundle) => ctx.workPackage.spec.skillLock?.some(skill => !!skill.bundleDigest);

/** The SDK only discovers checkout skills with the project source enabled. Refuse ambient settings before
 * launch on the machine that owns the checkout, including dangling symlinks and inherited project settings. */
function guardProjectSource(runtime: RuntimeHandle) {
  const cwd = realpathSync(runtime.workspacePath);
  for (let dir = cwd; ; dir = dirname(dir)) {
    const root = join(dir, ".claude");
    const stat = lstatSync(root, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || ["settings.json", "settings.local.json"].some(file => lstatSync(join(root, file), { throwIfNoEntry: false })) ||
        lstatSync(join(root, "skills"), { throwIfNoEntry: false })?.isSymbolicLink()))
      throw Error("Claude ACP cannot enable project skill discovery with ambient settings or linked directories");
    if (runtime.runtime === "docker" || dir === dirname(dir) || lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return;
  }
}

// Only the process owner can prepare or extend this attempt's settings. The controller may be remote.
const prepared = new WeakMap<RuntimeHandle, { dir: string; permissions: ReturnType<typeof claudePermissions> }>();

export function prepareClaudeSettings(runtime: RuntimeHandle, context: AgentContextBundle) {
  if (hasLockedBundle(context)) guardProjectSource(runtime);
  const home = runtime.runtime === "docker" ? join(runtime.workspacePath, ".devstudio", "home") : harnessHome(runtime);
  if (!home) throw new Error("Claude ACP requires a private harness home");
  const dir = join(home, ".claude");
  const directories = runtime.runtime === "docker" ? [join(runtime.workspacePath, ".devstudio"), home, dir] : [dir];
  for (const path of directories) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!lstatSync(path).isDirectory()) throw new Error("Unsafe Claude ACP settings directory");
  }
  const permissions = claudePermissions(runtime, context);
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ permissions }), { mode: 0o600, flag: "wx" });
  prepared.set(runtime, { dir, permissions });
}

export function attachClaudeAcpTools(runtime: RuntimeHandle, tools: readonly ToolDefinition[]) {
  const settings = prepared.get(runtime);
  if (!settings) throw Error("Claude ACP scratch permissions were not prepared");
  const { dir, permissions } = settings;
  const allow = [...permissions.allow, ...claudeStudioToolNames(tools)];
  const next = join(dir, "settings.next");
  writeFileSync(next, JSON.stringify({ permissions: { ...permissions, allow } }), { mode: 0o600, flag: "wx" });
  renameSync(next, join(dir, "settings.json"));
}

export function claudeSessionOptions(runtime: RuntimeHandle, context: AgentContextBundle, tools: readonly ToolDefinition[] = [], needsInventory = false) {
  const { model, effort } = context.workPackage.spec.execution ?? {};
  const permissions = claudePermissions(runtime, context);
  return { _meta: { claudeCode: { options: {
    permissionMode: permissions.defaultMode, strictMcpConfig: true, settingSources: needsInventory && hasLockedBundle(context) ? ["user", "project"] : ["user"],
    allowedTools: [...permissions.allow, ...claudeStudioToolNames(tools)], disallowedTools: permissions.deny,
    ...(model && { model }), ...(effort && { effort }),
  } } } };
}
