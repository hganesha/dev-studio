import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeHandle } from "../../packages/contracts/index.ts";
import { nowIso } from "../../packages/common/canonical.ts";
import { run } from "../../packages/common/fsutil.ts";
import { satisfies } from "../../packages/common/semver.ts";
import { claudeCliConfig } from "../harness-claude/index.ts";
import { piCliConfig } from "../harness-pi/index.ts";
import { acpHarness } from "./adapter.ts";
import { handshakeInfo, initializeParams } from "./client.ts";
import { object, permissionRules } from "./permissions.ts";
import { prepareClaudeSettings } from "./claude.ts";

const bridges = {
  claude: { command: "claude-agent-acp", name: "@agentclientprotocol/claude-agent-acp", version: "0.115.0" },
  pi: { command: "pi-acp", name: "pi-acp", version: "0.0.35" },
} as const;

/** Probe exactly the bridge we qualified. A CLI version or a successful --help cannot establish ACP support. */
async function probeBridge(harness: keyof typeof bridges, runtime?: RuntimeHandle) {
  const { command, name, version } = bridges[harness];
  const at = nowIso();
  const home = mkdtempSync(join(tmpdir(), "devstudio-bridge-probe-"));
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: initializeParams(harness === "claude") }) + "\n";
  try {
    const result = runtime?.runtime === "docker"
      ? await run("docker", ["exec", "-i", "-w", "/tmp", runtime.runtimeId, command], { input, timeoutMs: 10_000 })
      : await run(command, [], { input, timeoutMs: 10_000, cwd: home, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, CI: "1" } });
    if (result.code) throw Error();
    const response = object(JSON.parse(result.stdout));
    if (response.jsonrpc !== "2.0" || response.id !== 1) throw Error();
    const info = handshakeInfo(object(response.result)).agentInfo;
    if (info?.name !== name || info.version !== version) throw Error();
    // pi-acp starts an external pi only when a session opens. Initialize alone can succeed with an unusable CLI.
    if (harness === "pi") {
      const cli = runtime?.runtime === "docker"
        ? await run("docker", ["exec", "-w", "/tmp", runtime.runtimeId, "pi", "--version"], { timeoutMs: 15_000 })
        : await run("pi", ["--version"], { timeoutMs: 15_000, cwd: home, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, CI: "1" } });
      const pi = cli.stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0];
      if (cli.code || !pi) return { ok: false, at, detail: "pi --version did not return a usable version on the executing runtime" };
      if (!satisfies(pi, ">=0.81.0"))
        return { ok: false, at, detail: "pi-acp requires Pi 0.81.0 or newer on the executing runtime's PATH" };
    }
    return { ok: true, at, version, detail: `ACP v1 · ${name} ${version}` };
  } catch {
    return { ok: false, at, detail: `${command} missing or incompatible. Install ${name}@${version} and check ACP v1 initialize.` };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

export const probeClaudeAcp = (runtime?: RuntimeHandle) => probeBridge("claude", runtime);
export const probePiAcp = (runtime?: RuntimeHandle) => probeBridge("pi", runtime);

export const claudeAcpAdapter = () => acpHarness({
  cli: { ...claudeCliConfig, capabilities: { ...claudeCliConfig.capabilities,
    integration: { preferred: "claude.acp", fallback: null }, eventTransport: "ACP v1 (stdio JSON-RPC)",
    permissions: "Manual approvals, scratch-home permissions and Studio policy",
    limitations: ["Requires native and Docker permission parity before activation.", "Only subagents reported by Claude are observable."],
    supports: { ...claudeCliConfig.capabilities.supports, approvals: true, steer: true },
  } },
  launch(context, runtime) {
    prepareClaudeSettings(runtime, context);
    return { command: bridges.claude.command, args: [], cwd: runtime.workspacePath, env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } };
  },
  probe: probeClaudeAcp,
  policy(runtime, context) {
    const rules = permissionRules(runtime, context);
    if (runtime.runtime === "native") rules.cwd = realpathSync(runtime.workspacePath);
    return rules;
  },
});

export const piAcpAdapter = () => acpHarness({
  cli: { ...piCliConfig, capabilities: { ...piCliConfig.capabilities,
    integration: { preferred: "pi.acp", fallback: null }, eventTransport: "ACP v1 (stdio JSON-RPC)",
    permissions: "Studio policy for reported ACP permission requests",
    limitations: [
      "Explicit protocol: acp only. Pi does not forward all built-in shell and file operations for approval. Use a trusted workspace or Docker.",
      "Studio MCP tools are unavailable. Pi's bridge does not advertise HTTP/SSE and its stdio attachment is unverified.",
      "Pi exposes /skill:name without a source path. A command name cannot prove a locked skill loaded.",
      "Pi ACP uses the provider's default model and thinking level. Subagent reporting is unverified.",
    ],
    supports: { ...piCliConfig.capabilities.supports, approvals: true, steer: true },
  } },
  launch: (_context, runtime) => ({ command: bridges.pi.command, args: [], cwd: runtime.workspacePath, env: {} }),
  probe: probePiAcp, policy: permissionRules,
});
