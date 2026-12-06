import { credentialVariables } from "../harness-common/credentials.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliHarnessAdapter, tryJson, type CliHarnessConfig } from "../harness-common/base.ts";
import { CodexAppSession } from "./app-server.ts";
import { nowIso } from "../../packages/common/canonical.ts";
import { renderCodexReportPrompt } from "../../packages/prompts/index.ts";
import type {
  AgentContextBundle, AgentEvent, AgentInteractionResponse, ApprovalDecision, EnvironmentLease, HarnessExecutionRequest, RuntimeAdapter, RuntimeHandle, SessionHandle,
} from "../../packages/contracts/index.ts";

/**
 * Model tier as Codex config overrides: `-c model="…"` and `-c model_reasoning_effort="…"` (TOML strings). The same keys work
 * for `codex exec` and `codex app-server`; `exec` also has `--model`, but one form for both keeps them in step.
 */
export function codexTierArgs(context?: AgentContextBundle): string[] {
  const { model, effort } = context?.workPackage.spec.execution ?? {};
  return [...(model ? ["-c", `model=${JSON.stringify(model)}`] : []), ...(effort ? ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`] : [])];
}

/**
 * model-broker: on a run whose model requests Studio's proxy signs, Codex talks to a provider of its own whose `base_url` is
 * the proxy's broker route (OpenAI's API lives under `/v1`). Its `env_key` holds the placeholder credentials.ts sets (MODEL_BROKER_PLACEHOLDER), which the proxy replaces with the
 * connection's key, so Codex never holds a key. The same `-c` overrides work for `codex exec` and `codex app-server`.
 */
export function codexBrokerArgs(runtime?: RuntimeHandle): string[] {
  const broker = runtime?.modelBroker;
  if (!broker) return [];
  if (broker.provider !== "openai") throw new Error(`Codex cannot use a ${broker.provider} model connection`);
  const provider = "model_providers.devstudio_broker";
  return [
    "-c", 'model_provider="devstudio_broker"',
    "-c", `${provider}.name="Studio model proxy"`,
    "-c", `${provider}.base_url=${JSON.stringify(broker.baseUrl.replace(/\/+$/, "") + "/v1")}`,
    "-c", `${provider}.wire_api="responses"`,
    "-c", `${provider}.env_key="OPENAI_API_KEY"`,
    "-c", `${provider}.requires_openai_auth=false`,
  ];
}

type CodexIntegrationId = "codex.app-server" | "codex.exec";

/** Studio uses App Server from the first supported Codex CLI release. */
export function codexSupportsAppServer(version?: string) {
  const parsed = version?.match(/^(\d+)\.(\d+)(?:\.|$)/);
  return !!parsed && (Number(parsed[1]) > 0 || Number(parsed[2]) >= 171);
}

interface CodexOptions {
  integrationId?: CodexIntegrationId;
  mockProviderUrl?: string;
  approvalCommands?: string[];
}

class CodexCliAdapter extends CliHarnessAdapter {
  private interactiveSessions = new Map<string, CodexAppSession>();

  constructor(config: CliHarnessConfig, private options: CodexOptions) {
    super(config);
    const { mockProviderUrl } = options;
    if (mockProviderUrl) {
      const url = new URL(mockProviderUrl);
      if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password) {
        throw new Error("Codex mock provider must use loopback HTTP");
      }
    }
  }

  forIntegration(integrationId: CodexIntegrationId): CodexCliAdapter {
    if (this.options.integrationId === integrationId) return this;
    return codexAdapter({ ...this.options, integrationId });
  }

  async discover(force = false) {
    const capabilities = await super.discover(force);
    if (!capabilities.available || this.options.integrationId === "codex.exec") return capabilities;
    if (!codexSupportsAppServer(capabilities.version)) {
      if (!this.options.integrationId) return capabilities;
      return {
        ...capabilities, available: false, integration: { ...capabilities.integration, active: null },
        unsupportedReason: `codex.app-server requires Codex CLI >= 0.171, observed ${capabilities.version}`,
      };
    }
    return {
      ...capabilities,
      integration: { ...capabilities.integration, active: capabilities.integration.preferred },
      supports: { ...capabilities.supports, steer: true, approvals: true },
      supportsUserReplies: true,
    };
  }

  async preflight(lease: EnvironmentLease, runtime: RuntimeHandle) {
    const preflight = await super.preflight(lease, runtime);
    // Base preflight tests binary presence inside Docker. Check that binary's protocol floor too,
    // independently of anything installed on the controller or worker host.
    if (runtime.runtime === "docker" && this.options.integrationId === "codex.app-server") {
      const executable = preflight.checks.find(check => check.probe === "codex.executable");
      const version = executable?.detail.match(/\d+\.\d+\.\d+/)?.[0];
      const ok = !!executable?.ok && codexSupportsAppServer(version);
      preflight.checks.push({ probe: "codex.app-server", ok, durationMs: 0,
        detail: `requires Codex CLI >= 0.171, observed ${version ?? "unavailable"}` });
      preflight.ok &&= ok;
    }
    return preflight;
  }

  protected get needsCredential() { return !this.options.mockProviderUrl; }

  authStatus(runtime?: RuntimeHandle) {
    return this.options.mockProviderUrl ? { ok: true, detail: "disposable loopback mock provider" } : super.authStatus(runtime);
  }

  async prepare(context: AgentContextBundle, runtime: RuntimeHandle) {
    if (runtime.readOnlySource && runtime.runtime === "native" && !runtime.enforcedReadOnlySource) {
      throw new Error("Codex review requires the native runtime’s read-only sandbox");
    }
    const { mockProviderUrl, approvalCommands } = this.options;
    const interactive = this.options.integrationId
      ? this.options.integrationId === "codex.app-server"
      : runtime.runtime === "docker" || (await this.discover()).supportsUserReplies;
    const launch = await super.prepare(context, runtime);
    if (runtime.runtime === "native") {
      const home = join(launch.env.HOME ?? runtime.env.HOME, ".codex");
      mkdirSync(home, { recursive: true, mode: 0o700 });
      launch.env.CODEX_HOME = home;
    }
    if (!interactive) {
      if (mockProviderUrl) throw new Error("Codex mock provider is available for App Server sessions");
      // The report suffix was resolved on the control plane with the brief; codex exec takes its prompt as the last argument.
      const reportPrompt = context.renderedBrief?.codexReportPrompt;
      if (runtime.readOnlySource && reportPrompt) launch.args[launch.args.length - 1] = reportPrompt;
      return launch;
    }
    const commands = approvalCommands ?? (process.env.DEVSTUDIO_CODEX_APPROVAL_COMMANDS ?? "").split(",").map(command => command.trim()).filter(Boolean);
    if (!runtime.readOnlySource && commands.length) {
      if (commands.some(command => !/^[a-zA-Z0-9_.-]{1,128}$/.test(command))) {
        throw new Error("DEVSTUDIO_CODEX_APPROVAL_COMMANDS requires a comma-separated list of executable names");
      }
      const home = runtime.runtime === "docker" ? join(runtime.workspacePath, ".devstudio", "home", ".codex") : launch.env.CODEX_HOME;
      const rules = join(home, "rules");
      mkdirSync(rules, { mode: 0o700, recursive: true });
      writeFileSync(join(rules, "default.rules"), [...new Set(commands)].map(command =>
        `prefix_rule(pattern=[${JSON.stringify(command)}], decision="prompt")\n`).join(""), { mode: 0o600 });
    }
    const args = ["app-server", "--stdio", "--enable", "default_mode_request_user_input"];
    // the disposable mock provider serves one fixed model, so only the effort can follow the tier there
    args.push(...codexTierArgs(mockProviderUrl ? { ...context, workPackage: { ...context.workPackage, spec: { ...context.workPackage.spec,
      execution: { ...context.workPackage.spec.execution, model: undefined } } } } : context));
    if (!mockProviderUrl) args.push(...codexBrokerArgs(runtime)); // model-broker
    if (mockProviderUrl) {
      const provider = "model_providers.devstudio_mock";
      args.push(
        "--disable", "instant_interrupt",
        "-c", 'model="mock-model"',
        "-c", 'model_provider="devstudio_mock"',
        "-c", `${provider}.name="Dev Studio Mock"`,
        "-c", `${provider}.base_url=${JSON.stringify(mockProviderUrl)}`,
        "-c", `${provider}.wire_api="responses"`,
        "-c", `${provider}.requires_openai_auth=false`,
        "-c", "analytics.enabled=false",
      );
    }
    return { ...launch, args, keepStdinOpen: true };
  }

  async start(request: HarnessExecutionRequest, adapter: RuntimeAdapter) {
    const descriptor = request.execution.launchDescriptor;
    const interactive = descriptor ? descriptor.integrationId === "codex.app-server" : !!request.launch.keepStdinOpen;
    if (descriptor && (descriptor.harness !== this.id || descriptor.integrationId !== this.options.integrationId ||
        interactive !== !!request.launch.keepStdinOpen)) {
      throw new Error("Codex launch does not match its negotiated integration");
    }
    if (!interactive) {
      return { ...await super.start(request, adapter), interactive: false };
    }
    const session = new CodexAppSession(request, adapter);
    const handle = await session.start();
    this.interactiveSessions.set(handle.sessionId, session);
    return handle;
  }

  async *events(handle: SessionHandle, cursor = 0) {
    const session = this.interactiveSessions.get(handle.sessionId);
    yield* session ? session.events(cursor) : super.events(handle, cursor);
  }

  async inspect(handle: SessionHandle) {
    return this.interactiveSessions.get(handle.sessionId)?.result() ?? super.inspect(handle);
  }

  async steer(handle: SessionHandle, instruction: string) {
    const session = this.interactiveSessions.get(handle.sessionId);
    if (!session) return super.steer(handle, instruction);
    await session.steer(instruction);
  }

  async cancel(handle: SessionHandle) {
    const session = this.interactiveSessions.get(handle.sessionId);
    if (!session) return super.cancel(handle);
    await session.cancel();
  }

  pendingInteractions(handle: SessionHandle) {
    return this.interactiveSessions.get(handle.sessionId)?.pending() ?? [];
  }

  async respond(handle: SessionHandle, id: string, response: AgentInteractionResponse) {
    const session = this.interactiveSessions.get(handle.sessionId);
    if (!session) throw new Error("execution has no interactive Codex session");
    await session.respond(id, response);
  }

  async respondToApproval(requestId: string, decision: ApprovalDecision) {
    const session = [...this.interactiveSessions.values()].find(session =>
      session.pending().some(request => request.kind === "approval" && request.id === requestId));
    if (!session) throw new Error("Codex approval is no longer pending");
    await session.respond(requestId, { kind: "approval", decision });
  }
}

export const codexAdapter = (options: CodexOptions = {}) => new CodexCliAdapter({
  id: "codex", binary: "codex", versionArgs: ["--version"],
  declaredSurfaces: ["mcp", "skills", "subagents"],
  capabilities: {
    integration: { preferred: "codex.app-server", fallback: "codex.exec" },
    session: "Thread", eventTransport: "Structured RPC / JSONL", permissions: "Sandbox / approval policy", context: "Instructions / config (AGENTS.md)",
    modelSelection: "Supported OpenAI models", customTools: "Supported integrations (MCP)",
    supports: { steer: false, resume: false, approvals: false, cancel: true, structuredEvents: true, mcp: false },
  },
  credentialEnv: credentialVariables.codex, credentialFiles: [".codex/auth.json"],
  buildArgs: (prompt, cwd, runtime, context) => {
    const report = runtime?.readOnlySource;
    // Native read-only execution already applies an OS sandbox to the entire CLI process tree.
    // Codex cannot install a second Seatbelt or bwrap sandbox from inside it.
    const sandbox = report && runtime?.runtime === "native" ? ["--dangerously-bypass-approvals-and-sandbox"] :
      ["--sandbox", report ? "read-only" : "workspace-write"];
    return ["exec", "--json", ...codexTierArgs(context), ...codexBrokerArgs(runtime), ...sandbox, "--skip-git-repo-check", "-C", cwd,
      ...(report ? ["--output-last-message", ".devstudio/findings.json"] : []),
      report ? renderCodexReportPrompt(prompt) : prompt];
  },
  sessionRef: (e) => (e.data as any)?.thread_id,
  normalize(line): AgentEvent[] {
    const j = tryJson(line); const at = nowIso();
    if (!j) return [{ type: "raw", at, text: line }];
    const item = j.item ?? {};
    if (j.type === "thread.started") return [{ type: "message", at, text: `thread ${j.thread_id}`, data: j }];
    if (j.type === "item.started" && item.type === "command_execution") return [{ type: "tool.started", at, tool: "shell", text: item.command, data: j }];
    if (j.type === "item.completed" && item.type === "command_execution") return [{ type: "tool.completed", at, tool: "shell", text: `${item.command} → ${item.exit_code}`, data: j }];
    if (j.type === "item.completed" && item.type === "file_change") return [{ type: "tool.completed", at, tool: "apply_patch", text: (item.changes ?? []).map((c: any) => c.path).join(", "), data: j }];
    if (j.type === "item.completed" && item.type === "agent_message") return [{ type: "message", at, text: item.text, data: j }];
    if (j.type === "turn.failed" || j.type === "error") return [{ type: "error", at, text: j.error?.message ?? j.message, data: j }];
    if (j.type === "turn.completed") return [{ type: "message", at, text: "turn completed", data: j.usage }];
    return [{ type: "raw", at, text: j.type, data: j }];
  },
}, { ...options, integrationId: options.integrationId ?? (options.mockProviderUrl ? "codex.app-server" : undefined) });
