import { writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import type { HarnessIntegrationId, LaunchSpec, RuntimeHandle, ToolDefinition } from "../../packages/contracts/index.ts";
import { studioMcpSecrets, type StudioMcpConfig } from "../../packages/studio-tools/broker.ts";
import { run } from "../../packages/common/fsutil.ts";
import { attachClaudeAcpTools } from "../harness-acp/claude.ts";
import { attachClaudeTools } from "../harness-claude/index.ts";
import { protectLaunchValues } from "./credentials.ts";

/** Executed on the machine that owns the process. Only the local scratch files contain channel details. */
export async function attachStudioTools(launch: LaunchSpec, runtime: RuntimeHandle, id: HarnessIntegrationId,
    tools: readonly ToolDefinition[], { config, configPath }: { config: StudioMcpConfig; configPath: string }) {
  protectLaunchValues(runtime, [...studioMcpSecrets(config), configPath, ...Object.values(config.env), ...config.args, dirname(configPath)]);
  switch (id) {
    case "fixture.cli": launch.args.push("--studio-mcp-config", configPath); break;
    case "claude.cli": attachClaudeTools(launch, configPath, tools); break;
    case "codex.app-server":
    case "codex.exec": {
      const docker = runtime.runtime === "docker";
      const cwd = docker ? "/workspace" : runtime.workspacePath;
      const toml = [
        "project_root_markers = []", "features.apps = false", "features.plugins = false",
        "[projects." + JSON.stringify(cwd) + "]", 'trust_level = "untrusted"',
        "[mcp_servers.studio]", "required = true", 'default_tools_approval_mode = "approve"', "startup_timeout_sec = 15", "tool_timeout_sec = 30",
        "command = " + JSON.stringify(config.command), "args = " + JSON.stringify(config.args),
        "enabled_tools = " + JSON.stringify(tools.map(t => t.mcpName)), "[mcp_servers.studio.env]",
        ...Object.entries(config.env).map(([key, value]) => JSON.stringify(key) + " = " + JSON.stringify(value)), "",
      ].join("\n");
      if (docker) {
        const home = launch.env.CODEX_HOME = posix.join(posix.dirname(configPath), "codex");
        const write = await run("docker", ["exec", "-i", runtime.runtimeId, "sh", "-ec",
          'umask 077; mkdir "$1"; if test -f "$HOME/.codex/auth.json"; then cp "$HOME/.codex/auth.json" "$1/"; fi; cat > "$1/config.toml"', "sh", home], { input: toml });
        if (write.code) throw new Error("Could not configure the Codex scratch home");
      } else {
        writeFileSync(join(launch.env.CODEX_HOME, "config.toml"), toml, { flag: "wx", mode: 0o600 });
      }
      break;
    }
    case "opencode.acp":
    case "opencode.cli": {
      const base = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT || "{}");
      const permission = { ...base.permission };
      for (const tool of tools) permission["studio_" + tool.mcpName.replaceAll(".", "_")] = "allow";
      if (id === "opencode.cli") launch.args.splice(1, 0, "--pure");
      Object.assign(launch.env, {
        OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_DISABLE_AUTOUPDATE: "true",
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...base, permission, mcp: { studio: {
          type: "local", command: [config.command, ...config.args], environment: config.env, enabled: true, timeout: 15000,
        } } }),
      });
      break;
    }
    case "claude.acp": attachClaudeAcpTools(runtime, tools); break;
    case "fixture.acp": break; // The controller supplies the server in session/new.
    default: throw new Error("Unsupported Studio tool integration");
  }
}
