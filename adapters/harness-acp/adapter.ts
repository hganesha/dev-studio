import { fixtureSource } from "../harness-fixture/source.ts";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentContextBundle, AgentInteractionResponse, ApprovalDecision, EnvironmentLease, HarnessCapabilities, HarnessExecutionRequest,
  LaunchSpec, RuntimeAdapter, RuntimeHandle, SessionHandle } from "../../packages/contracts/index.ts";
import { nowIso } from "../../packages/common/canonical.ts";
import { ROOT, run } from "../../packages/common/fsutil.ts";
import { CliHarnessAdapter, PORTABLE_RESUME_NOTE, type CliHarnessConfig } from "../harness-common/base.ts";
import { AcpSession, handshakeInfo, initializeParams, type AcpTiming } from "./client.ts";
import { harnessLaunchEnv } from "../harness-common/credentials.ts";
import { openCodeCliConfig, openCodeModel } from "../harness-opencode/index.ts";
import { canAnswer, object, permissionRules } from "./permissions.ts";

interface AcpProbe { ok: boolean; at: string; detail: string; version?: string }
export interface AcpHarnessConfig {
  cli: CliHarnessConfig;
  launch(context: AgentContextBundle, runtime: RuntimeHandle): LaunchSpec;
  probe(runtime?: RuntimeHandle): Promise<AcpProbe>;
  policy: typeof permissionRules;
  timing?: AcpTiming;
}

export class AcpHarnessAdapter extends CliHarnessAdapter {
  private acpSessions = new Map<string, AcpSession>();
  private collected: string[] = [];
  constructor(private acp: AcpHarnessConfig) { super(acp.cli); }

  async discover(): Promise<HarnessCapabilities> {
    const { cli } = this.acp;
    const probe = await this.acp.probe();
    return {
      ...cli.capabilities, harness: cli.id, available: probe.ok, version: probe.version, unsupportedReason: probe.ok ? undefined : probe.detail,
      integration: { ...cli.capabilities.integration, active: probe.ok ? cli.capabilities.integration.preferred : null },
      limitations: [...cli.capabilities.limitations ?? [], PORTABLE_RESUME_NOTE],
      surfaces: {
        mcp: { declared: cli.declaredSurfaces?.includes("mcp") ?? false, attached: false },
        skills: { declared: cli.declaredSurfaces?.includes("skills") ?? false, attached: false },
        acp: { declared: true, attached: probe.ok, probe }, subagents: { declared: this.id === "fixture" || !!cli.declaredSurfaces?.includes("subagents"), attached: this.id === "fixture" && probe.ok },
      },
    };
  }

  authStatus(runtime?: RuntimeHandle) {
    return this.id === "fixture" ? { ok: true, detail: "fixture needs no credentials" } : super.authStatus(runtime);
  }
  async preflight(_lease: EnvironmentLease, runtime: RuntimeHandle) {
    const probe = await this.acp.probe(runtime);
    const base = this.needsCredential ? (await super.preflight(_lease, runtime)).checks : [
      { probe: "fixture.authentication", ...this.authStatus(runtime), durationMs: 0 },
      { probe: "workspace", ok: existsSync(runtime.workspacePath), detail: runtime.workspacePath, durationMs: 0 },
    ];
    const checks = [...base, { probe: `${this.id}.acp.initialize`, ok: probe.ok, detail: probe.detail, durationMs: 0 }];
    return { ok: checks.every(c => c.ok), checks };
  }
  async prepare(context: AgentContextBundle, runtime: RuntimeHandle) {
    const launch = this.acp.launch(context, runtime);
    return { ...launch, env: { ...harnessLaunchEnv(runtime), ...launch.env }, keepStdinOpen: true };
  }
  private session(handle: SessionHandle) {
    const session = this.acpSessions.get(handle.sessionId);
    if (!session) throw new Error("Unknown ACP session");
    return session;
  }
  async start(req: HarnessExecutionRequest, adapter: RuntimeAdapter) {
    const descriptor = req.execution.launchDescriptor;
    if (descriptor && (descriptor.integrationId !== this.acp.cli.capabilities.integration.preferred ||
        descriptor.harness !== this.id || !req.launch.keepStdinOpen)) throw new Error("ACP launch disagrees with its descriptor");
    const session = new AcpSession(req, adapter, this.acp.policy(req.runtime, req.context), this.acp.timing,
      canAnswer(req, this.acp.cli.capabilities.supports.approvals));
    const handle = await session.start();
    this.acpSessions.set(handle.sessionId, session);
    return handle;
  }
  async *events(handle: SessionHandle, cursor = 0) { yield* this.session(handle).events(cursor); }
  async inspect(handle: SessionHandle) { return this.acpSessions.get(handle.sessionId)?.inspect() ?? { state: "unknown" as const }; }
  async steer(handle: SessionHandle, instruction: string, interrupt = false) { await this.session(handle).steer(instruction, interrupt); }
  async cancel(handle: SessionHandle) { await this.session(handle).cancel(); }
  pendingInteractions(handle: SessionHandle) { return this.acpSessions.get(handle.sessionId)?.pending() ?? []; }
  async respond(handle: SessionHandle, id: string, response: AgentInteractionResponse) { await this.session(handle).respond(id, response); }
  async respondToApproval(id: string, decision: ApprovalDecision) {
    const session = [...this.acpSessions.values()].find(s => s.pending().some(p => p.id === id));
    if (!session) throw new Error("ACP approval is no longer pending");
    await session.respond(id, { kind: "approval", decision });
  }
  async collect(handle: SessionHandle, runtime: RuntimeHandle) {
    await this.session(handle).waitForExit();
    const artifacts = await super.collect(handle, runtime);
    if (!this.collected.includes(handle.sessionId)) this.collected.push(handle.sessionId);
    while (this.collected.length > this.retention) this.acpSessions.delete(this.collected.shift()!);
    return artifacts;
  }
}

export const acpHarness = (config: AcpHarnessConfig) => new AcpHarnessAdapter(config);
const script = resolve(ROOT, "adapters/harness-fixture/acp-agent.mjs");
function fixtureCommand(docker: boolean) {
  // node runs inside the container. The fixture source is part of the Studio installation.
  return docker ? { command: "node", args: ["--input-type=module", "-e", fixtureSource(script)] } : { command: process.execPath, args: [script] };
}

export async function probeFixtureAcp(runtime?: RuntimeHandle): Promise<AcpProbe> {
  const docker = runtime?.runtime === "docker";
  const { command, args } = fixtureCommand(docker);
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: initializeParams(true) }) + "\n";
  const result = docker
    ? await run("docker", ["exec", "-i", runtime.runtimeId, command, ...args], { timeoutMs: 5000, input })
    : await run(command, args, { timeoutMs: 5000, input });
  const at = nowIso();
  try {
    if (result.code) throw new Error(result.stderr.trim().slice(0, 200) || "ACP command unavailable");
    const response = object(JSON.parse(result.stdout));
    if (response.id !== 1 || response.jsonrpc !== "2.0") throw new Error("Invalid ACP initialize response");
    const info = handshakeInfo(object(response.result));
    return { ok: true, at, version: info.agentInfo?.version, detail: `ACP v1 · ${info.agentInfo?.name ?? "fixture"}` };
  } catch (error) { return { ok: false, at, detail: error instanceof Error ? error.message : String(error) }; }
}

export const fixtureAcpAdapter = (timing?: AcpTiming) => acpHarness({
  cli: {
    id: "fixture", binary: process.execPath, versionArgs: ["--version"], normalize: () => [], buildArgs: () => [script],
    capabilities: {
      integration: { preferred: "fixture.acp", fallback: null }, session: "Session", eventTransport: "ACP v1 (stdio JSON-RPC)",
      permissions: "Studio policy and interactive approvals", context: ".devstudio/context.json", modelSelection: "None (deterministic script)", customTools: "None",
      supports: { approvals: true, cancel: true, resume: false, steer: true, structuredEvents: true, mcp: false },
    }, credentialEnv: [], credentialFiles: [],
  },
  launch: (_context, runtime) => ({ ...fixtureCommand(runtime.runtime === "docker"), env: {}, cwd: runtime.workspacePath }),
  policy: permissionRules, probe: probeFixtureAcp, timing,
});

// OpenCode v1 loads this JSON after ordinary config files. A private harness home,
// --pure and disabled project config keep repository plugins and MCP servers out.
const openCodeEnv = { OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_DISABLE_AUTOUPDATE: "true" };
export async function probeOpenCodeAcp(runtime?: RuntimeHandle): Promise<AcpProbe> {
  const at = nowIso();
  const home = mkdtempSync(join(tmpdir(), "devstudio-acp-probe-"));
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: initializeParams(false) }) + "\n";
  try {
    const env = { ...openCodeEnv, OPENCODE_DISABLE_MODELS_FETCH: "true", PATH: process.env.PATH, HOME: home, TMPDIR: home };
    const probe = runtime?.runtime === "docker"
      ? await run("docker", ["exec", "-i", "-w", "/tmp", "-e", "OPENCODE_DISABLE_PROJECT_CONFIG=true", "-e", "OPENCODE_DISABLE_MODELS_FETCH=true", runtime.runtimeId,
          "opencode", "acp", "--pure"], { timeoutMs: 10_000, input })
      : await run("opencode", ["acp", "--pure"], { cwd: home, env, timeoutMs: 10_000, input });
    if (probe.code) return { ok: false, at, detail: "opencode acp --pure did not answer initialize" };
    const response = object(JSON.parse(probe.stdout));
    if (response.id !== 1 || response.jsonrpc !== "2.0") throw Error("Invalid ACP initialize response");
    const info = handshakeInfo(object(response.result));
    const version = info.agentInfo?.version;
    if (!version) throw Error("OpenCode ACP reported no agent version");
    return { ok: true, version, at, detail: `ACP v1 · OpenCode ${version}` };
  } catch { return { ok: false, at, detail: "OpenCode did not return a compatible ACP v1 initialize response" }; }
  finally { rmSync(home, { recursive: true, force: true }); }
}

export const openCodeAcpAdapter = () => acpHarness({
  cli: { ...openCodeCliConfig, capabilities: { ...openCodeCliConfig.capabilities, integration: { preferred: "opencode.acp", fallback: null },
    eventTransport: "ACP v1 (stdio JSON-RPC)", permissions: "Studio policy and one-time approvals", limitations: [],
    supports: { ...openCodeCliConfig.capabilities.supports, approvals: true, steer: true } } },
  launch(context, runtime) {
    const model = openCodeModel(context);
    const config = { ...(model && { model }), permission: { "*": "ask", external_directory: "deny", webfetch: "deny", websearch: "deny", task: "deny" } };
    return { command: "opencode", args: ["acp", "--pure"], cwd: runtime.workspacePath, env: { ...openCodeEnv, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } };
  },
  probe: probeOpenCodeAcp,
  policy(runtime, context) {
    const rules = permissionRules(runtime, context);
    // OpenCode reports canonical paths. macOS often gives the runner /var rather than /private/var.
    if (runtime.runtime === "native") rules.cwd = realpathSync(runtime.workspacePath);
    return rules;
  },
});
