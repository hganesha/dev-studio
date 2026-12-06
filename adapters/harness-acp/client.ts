import type { StudioMcpConfig } from "../../packages/studio-tools/broker.ts";
import type { AcpSkillCommands } from "../../packages/skills/acp-commands.ts";
import { pathToFileURL } from "node:url";
import type { AgentEvent, AgentInteraction, AgentInteractionResponse, HarnessExecutionRequest, RuntimeAdapter, SessionHandle, SessionStatus, ToolDefinition } from "../../packages/contracts/index.ts";
import { newId, nowIso } from "../../packages/common/canonical.ts";
import { JsonRpcPeer, type JsonObject, type RpcId } from "../harness-common/jsonrpc.ts";
import { AGENT_CANCELLED_TURN, renderTaskBrief } from "../harness-common/base.ts";
import { claudeSessionOptions } from "./claude.ts";
import { AcpEvents } from "./events.ts";
import { approvalCard, object, onceOption, permissionDecision, string, type PermissionRules } from "./permissions.ts";

export function initializeParams(subagents: boolean) {
  return { protocolVersion: 1, clientInfo: { name: "dev-studio", version: "1.0.0" },
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, plan: {}, session: { notices: {} }, ...(subagents && { subagents: {} }) } };
}

export function handshakeInfo(result: JsonObject) {
  if (result.protocolVersion !== 1) throw new Error(`Unsupported ACP protocol version ${String(result.protocolVersion)} (requires 1)`);
  const info = object(result.agentInfo);
  return { protocolVersion: 1, ...(typeof info.name === "string" && { agentInfo: {
    name: info.name.slice(0, 256), ...(typeof info.version === "string" && { version: info.version.slice(0, 256) }),
  } }) };
}

interface Pending {
  request: AgentInteraction;
  rpcId: RpcId;
  sessionId: string;
  options: unknown;
  toolCallId?: string;
}
export interface AcpTiming { drainMs?: number; graceMs?: number }
export class AcpSession {
  readonly handle: SessionHandle;
  private peer: JsonRpcPeer;
  private updates: AcpEvents;
  private history: AgentEvent[] = [];
  private wake = new Set<() => void>();
  private waiting = new Map<string, Pending>();
  private instructions: string[] = [];
  private early: JsonObject[] = [];
  private status: SessionStatus["state"] = "running";
  private error?: string;
  private done = false;
  private stopping = false;
  private cancelling = false;
  private interrupting = false;
  private inTurn = false;
  private canClose = false;
  private lastActivity = 0;
  private killTimer?: NodeJS.Timeout;
  private interruptTimer?: NodeJS.Timeout;
  private readonly grace: number;
  private readonly drain: number;

  /** `approver`: whether a person can answer an approval card for this run (see canAnswer). */
  constructor(private req: HarnessExecutionRequest & { acpSkills?: Pick<AcpSkillCommands, keyof AcpSkillCommands>; studioMcp?: StudioMcpConfig; studioTools?: readonly ToolDefinition[] }, private runtime: RuntimeAdapter, private rules: PermissionRules, timing: AcpTiming = {},
    private readonly approver = true) {
    this.handle = { sessionId: newId("SES"), harness: req.execution.agent.harness, interactive: true };
    this.grace = timing.graceMs ?? 3000;
    this.drain = timing.drainMs ?? 15_000;
    this.updates = new AcpEvents(event => this.push(event), this.handle.harness === "fixture" || this.handle.harness === "claude");
    this.peer = new JsonRpcPeer({ name: "ACP agent", jsonrpc: true,
      write: line => this.runtime.writeInput!(this.req.runtime, line),
      onNotification: (method, params) => {
        if (method === "_devstudio/fixture/expand" && this.handle.harness === "fixture" && params.sessionId === this.updates.root && this.updates.root) {
          this.updates.event(this.updates.root, "environment.expansion.requested", "Fixture requested environment expansion", { capability: string(params.capability), reason: string(params.reason) });
        }
        if (method !== "session/update") return;
        try {
          if (!this.updates.root && this.early.length < 64) this.early.push(params);
          else this.onUpdate(params);
        } catch (error) { void this.fail(error); }
      },
      onRequest: (id, method, params) => { void this.onRequest(id, method, params).catch(error => this.fail(error)); },
    });
  }

  private push(event: AgentEvent) {
    this.history.push(event);
    this.signal();
  }
  private signal() { for (const wake of [...this.wake]) wake(); }
  private changed(ms?: number) {
    return new Promise<void>(resolve => {
      const wake = () => { clearTimeout(timer); this.wake.delete(wake); resolve(); };
      const timer = ms === undefined ? undefined : setTimeout(wake, ms);
      this.wake.add(wake);
    });
  }

  async start() {
    if (!this.runtime.writeInput) throw new Error("ACP requires a runtime with interactive stdin");
    try {
      const proc = await this.runtime.launch(this.req.runtime, this.req.launch, (stream, line) => {
        if (!this.done && stream === "stdout") this.peer.receive(line);
      }, code => this.exited(code));
      this.handle.pid = proc.pid;
      const claude = this.handle.harness === "claude";
      const params = initializeParams(this.handle.harness === "fixture" || claude);
      // The pinned bridge only includes skill provenance when its AIR extension is negotiated.
      // It then sends the AIR child lifecycle in place of subagent_update.
      if (claude) Object.assign(params.clientCapabilities, { _meta: { jetbrains: { air: {
        version: 1, capabilities: ["nativeSubagentSessions", "backgroundSubagents"],
      } } } });
      const initialized = await this.peer.call("initialize", params);
      const info = handshakeInfo(initialized);
      const expected = this.req.execution.launchDescriptor?.expectedVersion;
      if (expected && info.agentInfo?.version !== expected) {
        throw new Error(`ACP ${this.handle.harness} version changed after preflight: expected ${expected}, observed ${info.agentInfo?.version ?? "unknown"}`);
      }
      const close = object(object(initialized.agentCapabilities).sessionCapabilities).close;
      this.canClose = !!close && typeof close === "object";
      const config = this.req.studioMcp;
      const mcp = object(initialized.agentCapabilities).mcpCapabilities;
      if (config && (!mcp || typeof mcp !== "object" || Array.isArray(mcp))) {
        throw new Error("Studio tool preflight failed: ACP agent did not advertise MCP support");
      }
      const mcpServers = config ? [{ name: "studio", command: config.command, args: config.args,
        env: Object.entries(config.env).map(([name, value]) => ({ name, value })) }] : [];
      const options = claude ? claudeSessionOptions(this.req.runtime, this.req.context, config ? this.req.studioTools : [], this.req.acpSkills?.needsInventory) : undefined;
      const session = await this.peer.call("session/new", { cwd: this.rules.cwd, mcpServers, ...options });
      const root = string(session.sessionId);
      if (!root) throw new Error("ACP agent returned no session ID");
      this.handle.providerSessionRef = this.updates.root = root;
      if (options) {
        const modes = object(session.modes);
        const modeId = options._meta.claudeCode.options.permissionMode;
        if (!Array.isArray(modes.availableModes) || !modes.availableModes.some(mode => object(mode).id === modeId))
          throw Error(`Claude ACP did not offer required permission mode ${modeId}`);
        if (modes.currentModeId !== modeId) await this.peer.call("session/set_mode", { sessionId: root, modeId });
      }
      this.updates.event(root, "session.started", `ACP v1 · ${this.handle.harness}.acp · ${info.agentInfo?.name ?? this.handle.harness} ${info.agentInfo?.version ?? ""}`.trim(), { integration: `${this.handle.harness}.acp`, ...info });
      for (const params of this.early.splice(0)) this.onUpdate(params);
      const brief = this.req.context.renderedBrief?.text ?? renderTaskBrief(this.req.context);
      const gate = this.req.acpSkills;
      if (gate?.needsInventory && !gate.received) {
        const deadline = Date.now() + 1500;
        while (!gate.received && !this.stopping && Date.now() < deadline) await this.changed(deadline - Date.now());
      }
      if (this.stopping) throw new Error("ACP closed before the initial prompt");
      void this.turns(gate?.firstPrompt(brief) ?? brief).catch(error => this.fail(error));
      return this.handle;
    } catch (error) {
      await this.fail(error);
      throw error;
    }
  }

  private onUpdate(params: JsonObject) {
    if (this.updates.knows(params.sessionId)) {
      this.lastActivity = Date.now();
      const update = object(params.update);
      const gate = params.sessionId === this.updates.root ? this.req.acpSkills : undefined;
      // A completion delta can omit the original input. Correlate before AcpEvents retires the call.
      const completed = gate && update.status === "completed" && (update.sessionUpdate === "tool_call" ||
        update.sessionUpdate === "tool_call_update") && string(update.toolCallId) ? this.updates.toolDetails(params.sessionId, update) : undefined;
      this.updates.update(params.sessionId, update);
      if (update.sessionUpdate === "available_commands_update") gate?.update(update.availableCommands);
      if (completed?.kind === "read") gate?.read(object(completed.rawInput).path ?? object(completed.rawInput).file_path);
      this.signal();
    }
  }
  private async turns(prompt: string) {
    const root = this.updates.root!;
    let initial = true;
    while (!this.stopping) {
      this.inTurn = true;
      // Resource links are a baseline ACP v1 prompt block. The working directory is that
      // of the agent process, which can differ from the controller's workspace mirror.
      const blocks: JsonObject[] = [{ type: "text", text: prompt }];
      if (initial) {
        const taskPath = this.rules.cwd.replace(/[\\/]$/, "") + "/.devstudio/TASK.md";
        const uri = pathToFileURL(taskPath, { windows: /^[A-Za-z]:[\\/]/.test(taskPath) }).href;
        blocks.push({ type: "resource_link", uri, name: "TASK.md", mimeType: "text/markdown" });
        initial = false;
      }
      const response = await this.peer.call("session/prompt", { sessionId: root, prompt: blocks }, 0);
      this.inTurn = false;
      clearTimeout(this.interruptTimer);
      this.updates.flush(root);
      if (this.cancelling) break;
      // §4.4 maps `cancelled` to a cancelled session only when Studio asked for it (cancel, or interrupt-and-steer).
      // An agent that cancels its own turn has failed: the engine verifies its work and may retry.
      if (response.stopReason === "cancelled" && !this.interrupting) throw new Error(AGENT_CANCELLED_TURN);
      if (response.stopReason !== "end_turn" && response.stopReason !== "cancelled") throw new Error(`ACP prompt stopped: ${String(response.stopReason)}`);
      if (response.stopReason === "end_turn") this.req.acpSkills?.finished();
      this.interrupting = false;
      const deadline = Date.now() + this.drain;
      // A background Claude task can be announced after the parent prompt has already returned.
      const observeLate = this.handle.harness === "claude";
      if (observeLate) this.lastActivity = Date.now();
      while (!this.stopping && !this.cancelling && !this.instructions.length) {
        const remaining = deadline - Date.now();
        if (this.updates.busy || this.waiting.size) {
          if (remaining <= 0) throw new Error("ACP child work or permission still pending at drain deadline");
          await this.changed(remaining);
          continue;
        }
        // There is no prompt response for the parent's final reaction to a child. Allow
        // trailing parent updates before closing, still bounded by the original deadline.
        const settle = this.lastActivity + Math.min(observeLate ? 500 : 100, this.drain / 2) - Date.now();
        if ((!observeLate && !this.updates.children.size) || remaining <= 0 || settle <= 0) break;
        await this.changed(Math.min(settle, remaining));
      }
      if (this.cancelling || !this.instructions.length) break;
      prompt = this.instructions.shift()!;
    }
    if (!this.stopping) await this.shutdown();
  }

  private async onRequest(rpcId: RpcId, method: string, params: JsonObject) {
    if (method !== "session/request_permission") {
      await this.peer.reject(rpcId, -32601, "Client method unavailable");
      return;
    }
    const id = params.sessionId;
    if (!this.updates.knows(id) || this.cancelling || this.interrupting || this.stopping) {
      await this.peer.respond(rpcId, { outcome: { outcome: "cancelled" } });
      return;
    }
    const tool = this.updates.toolDetails(id, object(params.toolCall));
    const d = permissionDecision(tool, this.rules, this.approver);
    const request = approvalCard(newId("INT"), tool, d);
    const pending: Pending = { request, rpcId, sessionId: id, options: params.options, toolCallId: string(tool.toolCallId) };
    if (d.outcome === "ask" && onceOption(params.options, "allow_once").outcome === "selected") {
      this.waiting.set(request.id, pending);
      this.updates.event(id, "interaction.requested", request.kind === "approval" ? request.reason ?? "Approval requested" : "Approval requested", { ...request, toolCallId: pending.toolCallId });
    } else await this.answer(pending, d.outcome === "ask" ? "reject_once" : d.outcome, d.rule, "policy");
  }

  private async answer(pending: Pending, kind: "allow_once" | "reject_once" | "cancelled", rule: string, decidedBy: string) {
    this.waiting.delete(pending.request.id);
    const outcome = kind === "cancelled" ? { outcome: "cancelled" } : onceOption(pending.options, kind);
    await this.peer.respond(pending.rpcId, { outcome });
    this.updates.event(pending.sessionId, "interaction.resolved", "ACP permission resolved", {
      id: pending.request.id, kind: "approval", toolCallId: pending.toolCallId, rule, decidedBy, decision: outcome.outcome === "selected" ? kind : "cancelled",
    });
  }

  pending() { return [...this.waiting.values()].map(entry => entry.request); }
  async respond(id: string, response: AgentInteractionResponse) {
    const pending = this.waiting.get(id);
    if (!pending || response.kind !== "approval") throw new Error("ACP approval is no longer pending or response is invalid");
    await this.answer(pending, response.decision === "approve" ? "allow_once" : "reject_once", "requires human approval", "human");
  }

  async steer(instruction: string, interrupt = false) {
    if (this.stopping || this.cancelling || this.done) throw new Error("ACP session has ended");
    this.instructions.push(instruction);
    if (interrupt && this.inTurn && !this.interrupting) {
      this.interrupting = true;
      // Bounded like cancel: an agent that does not end the turn within the grace period fails the attempt.
      this.interruptTimer = setTimeout(() => {
        if (this.interrupting && this.inTurn && !this.cancelling) {
          void this.fail(new Error(`ACP agent did not stop its turn within ${this.grace} ms of an interrupt`));
        }
      }, this.grace);
      await this.cancelTurn();
    }
    this.signal();
  }

  private async cancelTurn() {
    // The agent must see session/cancel before the replies. Otherwise a `cancelled` reply reads as one rejected tool
    // call, and the agent may run its next tool before the cancel arrives.
    await this.peer.notify("session/cancel", { sessionId: this.updates.root });
    for (const child of this.updates.children.values()) {
      if (child.canCancel && child.state !== "idle") await this.peer.notify("session/cancel", { sessionId: child.id });
    }
    await Promise.all([...this.waiting.values()].map(p => this.answer(p, "cancelled", "turn cancelled", "studio")));
  }

  async cancel() {
    if (this.done || this.cancelling) return;
    this.cancelling = true;
    this.status = "cancelled";
    this.scheduleKill();
    try { await this.cancelTurn(); } finally { this.signal(); }
  }

  private scheduleKill() {
    this.killTimer ??= setTimeout(() => {
      if (!this.done) void this.runtime.terminate(this.req.runtime).catch(error => { this.error = String(error); });
    }, this.grace);
  }
  private async shutdown() {
    this.stopping = true;
    this.updates.flush();
    this.scheduleKill();
    await Promise.all([...this.waiting.values()].map(p => this.answer(p, "cancelled", "session ended", "studio")));
    if (this.canClose) await this.peer.call("session/close", { sessionId: this.updates.root }, this.grace);
    await this.runtime.writeInput!(this.req.runtime, null);
  }
  private async fail(cause: unknown) {
    if (this.done) return;
    this.stopping = true;
    this.error = cause instanceof Error ? cause.message : String(cause);
    if (!this.cancelling) this.status = "failed";
    await Promise.allSettled([...this.waiting.values()].map(p => this.answer(p, "cancelled", "session failed", "studio")));
    await this.runtime.terminate(this.req.runtime).catch(() => {});
    this.signal();
  }
  private exited(code: number | null) {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.killTimer);
    clearTimeout(this.interruptTimer);
    this.peer.close();
    this.updates.flush();
    this.waiting.clear();
    if (this.status === "running") this.status = this.stopping && code === 0 ? "completed" : "failed";
    if (this.handle.harness === "claude" && this.updates.root && !this.updates.children.size)
      this.updates.event(this.updates.root, "message", "Claude reported no subagent events. Child activity was not observable.", { childObservation: "unavailable" });
    const acpUsage = this.updates.usageEvidence();
    this.push({ type: this.status === "completed" ? "completed" : "error", at: nowIso(), ...(acpUsage && { data: { acpUsage } }),
      text: this.error ?? (this.status === "failed" ? `ACP process exited unexpectedly (${code})` : `ACP session ${this.status}`) });
  }

  inspect(): SessionStatus { return { state: this.status, detail: this.error }; }
  async *events(cursor = 0) {
    while (true) {
      while (cursor < this.history.length) yield this.history[cursor++];
      if (this.done) return;
      await this.changed();
    }
  }
  async waitForExit() { while (!this.done) await this.changed(); }
}
