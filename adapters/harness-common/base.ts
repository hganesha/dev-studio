import { powerShellInvocation, windowsCommand } from "../runtime-native/windows.ts";
import { runtimeCommand } from "../../packages/verification-engine/runtime.ts";
import { STAGE_ALL } from "../../packages/common/fsutil.ts";
import { existsSync } from "node:fs";
import { probeCredential, harnessLaunchEnv, boundStatus, discoverHarnessCommand } from "./credentials.ts";
import type {
  CodingHarnessAdapter, HarnessCapabilities, HarnessId, EnvironmentLease, RuntimeHandle, PreflightResult, AgentContextBundle, LaunchSpec,
  HarnessExecutionRequest, RuntimeAdapter, SessionHandle, AgentEvent, SessionStatus, ApprovalDecision, ResumeRequest, ExecutionArtifacts, ResourceBinding,
} from "../../packages/contracts/index.ts";
import { renderBrief, renderLaunchPrompt, renderServicesNote } from "../../packages/prompts/index.ts";
import { git } from "../../packages/common/fsutil.ts";
import { newId, nowIso } from "../../packages/common/canonical.ts";

/** Finished sessions kept so late events() / inspect() calls still work. Older ones are dropped from memory. */
export const SESSION_RETENTION = 20;
export const PORTABLE_RESUME_NOTE = "Resume restores work from the portable checkpoint, not the provider's own session.";
export const HEADLESS_NOTE = "Headless: cannot ask for approval; actions outside the pre-approved set are refused.";
/**
 * Failure reason when a harness ends its turn as cancelled or interrupted although Studio did not ask it to. Only a
 * Studio-requested cancel yields a cancelled session; this one is an ordinary failure that is verified and may be retried.
 */
export const AGENT_CANCELLED_TURN = "the agent cancelled its own turn";

interface Session { handle: SessionHandle; runtime: RuntimeHandle; adapter: RuntimeAdapter; events: AgentEvent[]; waiters: (() => void)[]; done: boolean; status: SessionStatus["state"]; log: string[]; collected: boolean; retired: boolean }

/** Renders the canonical context bundle into a harness-neutral task brief (§28 hydration; registries/prompts/dispatch.task-brief.md). */
export function renderTaskBrief(ctx: AgentContextBundle, reportDelivery: "file" | "reply" = "file"): string {
  return renderBrief(ctx, reportDelivery);
}

/** The .devstudio/TASK.md file: the brief plus the isolated services the runtime bound for this run. */
export function renderTaskFile(ctx: AgentContextBundle, bindings: ResourceBinding[] = []): string {
  return renderTaskBrief(ctx) + renderServicesNote(bindings);
}

/**
 * The prompt a CLI harness is started with. Dispatch renders it once on the control plane (`renderedBrief`, see
 * renderDispatchBrief), so a local or remote harness sends exactly the TASK.md text; rendering here from the seeds is only
 * for a bundle that was not dispatched, such as a test's.
 */
export function launchPrompt(ctx: AgentContextBundle): string {
  return ctx.renderedBrief?.launchPrompt ?? renderLaunchPrompt(renderTaskBrief(ctx));
}

/** Credential broker view: only the specific variables a harness needs are forwarded (§32.3). */
export function brokerCredentials(names: string[]): { env: Record<string, string>; bound: string[] } {
  const env: Record<string, string> = {}, bound: string[] = [];
  for (const n of names) if (process.env[n]) { env[n] = process.env[n]!; bound.push(n); }
  return { env, bound };
}

export interface CliHarnessConfig {
  id: HarnessId;
  binary: string;
  versionArgs: string[];
  declaredSurfaces?: (keyof HarnessCapabilities["surfaces"])[];
  capabilities: Omit<HarnessCapabilities, "harness" | "available" | "version" | "integration" | "surfaces"> & { integration: Omit<HarnessCapabilities["integration"], "active"> };
  credentialEnv: string[];
  credentialFiles: string[];
  buildArgs(prompt: string, cwd: string, runtime?: RuntimeHandle, context?: AgentContextBundle): string[];
  normalize(line: string): AgentEvent[];
  sessionRef?(ev: AgentEvent): string | undefined;
}

/**
 * Base adapter for harnesses driven through their headless CLI fallback.
 * Capability negotiation is explicit: unsupported operations throw rather than being simulated (§25).
 */
export class CliHarnessAdapter implements CodingHarnessAdapter {
  readonly id: HarnessId;
  protected sessions = new Map<string, Session>();
  /** Sessions that are finished and collected or cancelled, oldest first. Only the newest SESSION_RETENTION stay in memory. */
  private retired: string[] = [];
  protected retention = SESSION_RETENTION;
  private cached?: HarnessCapabilities;
  constructor(protected cfg: CliHarnessConfig) { this.id = cfg.id; }

  async discover(force = false): Promise<HarnessCapabilities> {
    if (this.cached && !force) return this.cached;
    const r = await discoverHarnessCommand(this.cfg.binary, this.cfg.versionArgs);
    const available = r.code === 0;
    this.cached = {
      harness: this.id, available, version: available ? (r.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? r.stdout.trim().slice(0, 40)) : undefined,
      ...this.cfg.capabilities,
      surfaces: {
        mcp: { declared: this.cfg.declaredSurfaces?.includes("mcp") ?? false, attached: false },
        acp: { declared: this.cfg.declaredSurfaces?.includes("acp") ?? false, attached: false },
        skills: { declared: this.cfg.declaredSurfaces?.includes("skills") ?? false, attached: false },
        subagents: { declared: this.cfg.declaredSurfaces?.includes("subagents") ?? false, attached: false },
      },
      limitations: [...(this.cfg.capabilities.limitations ?? []), ...(this.cfg.capabilities.supports.resume ? [] : [PORTABLE_RESUME_NOTE])],
      integration: { preferred: this.cfg.capabilities.integration.preferred, fallback: this.cfg.capabilities.integration.fallback, active: available ? this.cfg.capabilities.integration.fallback ?? this.cfg.capabilities.integration.preferred : null },
      unsupportedReason: available ? undefined : `'${this.cfg.binary}' executable not found on runner`,
    };
    return this.cached;
  }

  authStatus(runtime?: RuntimeHandle): { ok: boolean; detail: string } {
    return boundStatus(this.cfg, runtime);
  }

  protected get needsCredential() { return this.id !== "fixture"; }

  async preflight(_lease: EnvironmentLease, runtime: RuntimeHandle): Promise<PreflightResult> {
    const auth = this.needsCredential ? await probeCredential(runtime, this.cfg) : this.authStatus(runtime);
    const env = harnessLaunchEnv(runtime);
    const cli = await runtimeCommand(runtime, process.platform === "win32" && runtime.runtime === "native"
      ? powerShellInvocation(windowsCommand(this.cfg.binary, this.cfg.versionArgs, { ...runtime.env, ...env }))
      : [this.cfg.binary, ...this.cfg.versionArgs]
      .map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(" "), 15_000, { secretEnv: env });
    const version = cli.stdout.match(/\d+\.\d+\.\d+/)?.[0];
    const checks = [
      { probe: `${this.id}.executable`, ok: cli.code === 0, detail: `${this.id} on ${runtime.runtime}: ${cli.code === 0 ? version ?? "available" : "executable unavailable"}`, durationMs: 0 },
      { probe: `${this.id}.authentication`, ok: auth.ok, detail: auth.detail, durationMs: 0 },
      ...(runtime.runtime === "docker" && this.id !== "fixture" ? [{ probe: `${this.id}.model-proxy`,
        ok: !!runtime.env.DEVSTUDIO_MODEL_PROXY, detail: runtime.env.DEVSTUDIO_MODEL_PROXY ? "isolated model egress enabled" : "select approved-model-endpoints for a model-backed Docker job", durationMs: 0 }] : []),
      { probe: `${this.id}.workspace`, ok: existsSync(runtime.workspacePath), detail: runtime.workspacePath, durationMs: 0 },
    ];
    return { ok: checks.every((c) => c.ok), checks };
  }

  async prepare(context: AgentContextBundle, runtime: RuntimeHandle): Promise<LaunchSpec> {
    const prompt = launchPrompt(context);
    return { command: this.cfg.binary, args: this.cfg.buildArgs(prompt, runtime.runtime === "docker" ? "/workspace" : runtime.workspacePath, runtime, context), env: harnessLaunchEnv(runtime), cwd: runtime.workspacePath };
  }

  /** Called when a session may no longer be needed: once it has finished and been collected or cancelled it joins the bounded recent window. */
  private retire(s: Session) {
    if (s.retired || !s.done || !(s.collected || s.status === "cancelled")) return;
    s.retired = true; this.retired.push(s.handle.sessionId);
    while (this.retired.length > this.retention) this.sessions.delete(this.retired.shift()!);
  }

  protected push(s: Session, ev: AgentEvent) { s.events.push(ev); const w = s.waiters.splice(0); w.forEach((f) => f()); }

  async start(req: HarnessExecutionRequest & { studioMcpProbe?: HarnessCapabilities["surfaces"]["mcp"]["probe"] }, adapter: RuntimeAdapter): Promise<SessionHandle> {
    const caps = await this.discover();
    if (!caps.available && !req.launch.remoteHarness && req.runtime.runtime !== "docker") throw new Error(`harness ${this.id} unavailable: ${caps.unsupportedReason}`);
    const handle: SessionHandle = { sessionId: newId("SES"), harness: this.id };
    const s: Session = { handle, runtime: req.runtime, adapter, events: [], waiters: [], done: false, status: "running", log: [], collected: false, retired: false };
    this.sessions.set(handle.sessionId, s);
    const integration = req.execution.launchDescriptor?.integrationId ?? caps.integration.active;
    // Only the session's own successful attachment can change the capability reported for this run.
    const probe = req.studioMcpProbe;
    const mcp = probe?.ok ? { ...caps.surfaces.mcp, attached: true, probe } : caps.surfaces.mcp;
    this.push(s, { type: "session.started", at: nowIso(), text: `${integration} session`, data: { integration, surfaces: { mcp } } });
    const p = await adapter.launch(req.runtime, req.launch, (stream, line) => {
      s.log.push(`[${stream}] ${line}`);
      const evs = stream === "stdout" ? this.cfg.normalize(line) : [{ type: "raw" as const, at: nowIso(), text: line }];
      for (const e of evs) { const ref = this.cfg.sessionRef?.(e); if (ref) handle.providerSessionRef = ref; this.push(s, e); }
    }, (code) => {
      if (s.status === "running") s.status = code === 0 ? "completed" : "failed";
      this.push(s, { type: s.status === "completed" ? "completed" : "error", at: nowIso(), text: `process exited with code ${code}` });
      s.done = true; const w = s.waiters.splice(0); w.forEach((f) => f());
      this.retire(s);
    });
    handle.pid = p.pid;
    return handle;
  }

  async *events(session: SessionHandle, cursor = 0): AsyncIterable<AgentEvent> {
    const s = this.sessions.get(session.sessionId); if (!s) return;
    let i = cursor;
    while (true) {
      while (i < s.events.length) yield s.events[i++];
      if (s.done) return;
      await new Promise<void>((r) => s.waiters.push(r));
    }
  }
  async inspect(session: SessionHandle): Promise<SessionStatus> { return { state: this.sessions.get(session.sessionId)?.status ?? "unknown" }; }
  async respondToApproval(requestId: string, _d: ApprovalDecision): Promise<void> {
    if (!this.cfg.capabilities.supports.approvals) throw new Error(`${this.id} (${this.cfg.capabilities.integration.fallback ?? this.cfg.capabilities.integration.preferred}) does not support interactive approvals; approvals are pre-resolved by policy (request ${requestId})`);
    throw new Error(`${this.id}: approval bridge requires the ${this.cfg.capabilities.integration.preferred} integration`);
  }
  async steer(session: SessionHandle, instruction: string): Promise<void> {
    if (!this.cfg.capabilities.supports.steer) throw new Error(`${this.id} headless CLI does not support mid-session steering; steering will be applied at the next attempt boundary`);
    const s = this.sessions.get(session.sessionId); if (!s) throw new Error("unknown session");
    this.push(s, { type: "message", at: nowIso(), text: `steering queued: ${instruction}` });
  }
  async cancel(session: SessionHandle): Promise<void> {
    const s = this.sessions.get(session.sessionId); if (!s) return;
    s.status = "cancelled"; await s.adapter.terminate(s.runtime); this.retire(s);
  }
  async resume(req: ResumeRequest, adapter: RuntimeAdapter): Promise<SessionHandle> {
    // Always portable: the work is rebuilt from the checkpoint and the provider session reference is not used, which is why
    // capabilities report supports.resume = false. Provider-native resume would need each CLI's session flag and a test per CLI.
    const launch = await this.prepare(req.context, req.runtime);
    return this.start({ execution: req.execution, context: req.context, launch, runtime: req.runtime }, adapter);
  }
  async collect(session: SessionHandle, runtime: RuntimeHandle): Promise<ExecutionArtifacts> {
    const s = this.sessions.get(session.sessionId);
    if (s) { s.collected = true; this.retire(s); }
    await git(runtime.workspacePath, ...STAGE_ALL);
    const diff = (await git(runtime.workspacePath, "diff", "--cached", "HEAD")).stdout;
    const files = (await git(runtime.workspacePath, "diff", "--cached", "--name-only", "HEAD")).stdout.split("\n").filter(Boolean);
    return { diff, changedFiles: files, log: s?.log ?? [] };
  }
}

export const tryJson = (line: string): any => { try { return JSON.parse(line); } catch { return undefined; } };
