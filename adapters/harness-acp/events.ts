import type { AgentEvent, ExecutionEvidence } from "../../packages/contracts/index.ts";
import { nowIso } from "../../packages/common/canonical.ts";
import type { JsonObject } from "../harness-common/jsonrpc.ts";
import { object, string } from "./permissions.ts";

interface Child { id: string; parentId: string; title?: string; state?: string; stopReason?: string; canCancel: boolean; toolCallId?: string }
const participantFields = ["senderSessionId", "recipientSessionId", "senderMessageId", "recipientMessageId"] as const;
type MessageParticipants = Partial<Record<typeof participantFields[number], string>>;
interface DirectedMessage {
  text: string;
  participants: MessageParticipants;
  emitted?: { text: string; participants: MessageParticipants };
}
type UsageEvidence = NonNullable<ExecutionEvidence["acpUsage"]>;
type UsageSnapshot = Pick<UsageEvidence["sessions"][number], "used" | "size" | "cost">;
const MAX_TEXT = 64_000;
const rows = (value: unknown) => Array.isArray(value) ? value.slice(0, 256).map(object) : [];

/** State belongs to one connection. A session ID is meaningful only on that connection. */
export class AcpEvents {
  root?: string;
  readonly children = new Map<string, Child>();
  private messages = new Map<string, Map<string, string>>();
  private directed = new Map<string, Map<string, DirectedMessage>>();
  private pendingDirected = new Map<string, Set<string>>();
  private usage = new Map<string, UsageSnapshot>();
  private pendingUsage = new Set<string>();
  private tools = new Map<string, Map<string, JsonObject>>();

  constructor(private emit: (event: AgentEvent) => void, private subagents: boolean) {}

  knows(id: unknown): id is string { return typeof id === "string" && (id === this.root || this.children.has(id)); }
  get busy() { return [...this.children.values()].some(c => c.state !== "idle"); }

  event(id: string, type: AgentEvent["type"], text: string, data: JsonObject = {}, tool?: string) {
    const subagent = this.children.get(id);
    const usage = this.pendingUsage.delete(id) ? this.usage.get(id) : undefined;
    this.emit({ type, text: text.slice(0, MAX_TEXT), at: nowIso(), tool,
      ...(subagent && { child: { id, ...(subagent.title && { label: subagent.title }), ...(subagent.toolCallId && { parentToolCallId: subagent.toolCallId }) } }),
      data: { ...data, sessionId: id, ...(subagent && { subagent: { ...subagent } }), ...(usage && { usage }) } });
  }

  flush(id?: string) {
    if (id === undefined) {
      for (const session of new Set([...this.messages.keys(), ...this.pendingDirected.keys()])) this.flush(session);
      for (const session of this.pendingUsage) this.event(session, "message", "Session usage updated");
      return;
    }
    for (const [messageId, text] of this.messages.get(id) ?? []) this.event(id, "message", text, { messageId });
    this.messages.delete(id);
    for (const messageId of this.pendingDirected.get(id) ?? []) {
      const message = this.directed.get(id)!.get(messageId)!;
      const previous = message.emitted;
      const sameText = previous?.text === message.text;
      if (sameText && participantFields.every(key => previous.participants[key] === message.participants[key])) continue;
      const append = previous && message.text.startsWith(previous.text);
      const contentChange = sameText ? "unchanged" : append ? "append" : "replace";
      this.event(id, "message", append ? message.text.slice(previous.text.length) : message.text,
        { sessionUpdate: "session_message", messageId, contentChange, ...message.participants });
      message.emitted = { text: message.text, participants: { ...message.participants } };
    }
    this.pendingDirected.delete(id);
  }

  /** ACP permission requests can refer to a previously reported tool by ID alone.
   * ToolCallUpdate omits unchanged fields and treats null input/locations as unchanged. */
  toolDetails(sessionId: string, update: JsonObject): JsonObject {
    const id = string(update.toolCallId);
    const previous = id && this.tools.get(sessionId)?.get(id);
    const details = { ...(previous || {}), toolCallId: id };
    for (const key of ["kind", "title", "rawInput", "locations"] as const) {
      if (update[key] != null) Object.assign(details, { [key]: update[key] });
    }
    return details;
  }

  usageEvidence(): UsageEvidence | undefined {
    if (!this.usage.size) return;
    const totalCost = this.root && this.usage.get(this.root)?.cost;
    const sessions = Array.from(this.usage, ([sessionId, snapshot]) => {
      const parentSessionId = this.children.get(sessionId)?.parentId;
      return { sessionId, ...(parentSessionId && { parentSessionId }), ...snapshot };
    });
    return { sessions, ...(totalCost && { totalCost }) };
  }

  private directedUpdate(id: string, update: JsonObject) {
    const messageId = string(update.messageId);
    if (!messageId || !this.subagents) return;
    const transcript = this.directed.get(id) ?? new Map<string, DirectedMessage>();
    this.directed.set(id, transcript);
    const message = transcript.get(messageId) ?? { text: "", participants: {} as MessageParticipants };
    if (update.sessionUpdate === "session_message_chunk") {
      const block = object(update.content);
      if (block.type !== "text" || typeof block.text !== "string") return;
      message.text = (message.text + block.text).slice(0, MAX_TEXT);
    } else {
      for (const key of participantFields) {
        if (update[key] === null) delete message.participants[key];
        else if (typeof update[key] === "string") message.participants[key] = update[key];
      }
      if (update.content === null) message.text = "";
      if (Array.isArray(update.content)) {
        message.text = "";
        for (const block of update.content.map(object)) {
          if (block.type === "text") message.text += string(block.text)?.slice(0, MAX_TEXT - message.text.length) ?? "";
          if (message.text.length === MAX_TEXT) break;
        }
      }
    }
    transcript.set(messageId, message);
    const pending = this.pendingDirected.get(id) ?? new Set<string>();
    this.pendingDirected.set(id, pending.add(messageId));
  }

  update(id: string, update: JsonObject) {
    // Claude Agent ACP uses this lifecycle when AIR skill metadata is enabled.
    if (this.subagents && update.sessionUpdate === "subagent_spawned") {
      this.update(id, { sessionUpdate: "subagent_update", sessionId: update.subagentSessionId, title: update.name,
        capabilities: update.capabilities, state: { state: "running" } });
      return;
    }
    if (this.subagents && update.sessionUpdate === "subagent_state_update") {
      const terminal = ["completed", "cancelled", "failed"].includes(String(update.state));
      this.update(id, { sessionUpdate: "subagent_update", sessionId: update.subagentSessionId,
        state: { state: terminal ? "idle" : "running", ...(terminal && { stopReason: update.state }) } });
      return;
    }
    const variant = update.sessionUpdate;
    const contents = object(update.content);
    if (variant === "session_message" || variant === "session_message_chunk") {
      this.directedUpdate(id, update);
      return;
    }
    if (variant === "agent_message_chunk") {
      if (contents.type !== "text") return;
      const messages = this.messages.get(id) ?? new Map<string, string>();
      this.messages.set(id, messages);
      const key = string(update.messageId) ?? "message";
      messages.set(key, ((messages.get(key) ?? "") + (string(contents.text) ?? "")).slice(0, MAX_TEXT));
      return;
    }
    if (variant === "agent_thought_chunk") return;
    this.flush(id);
    if (variant === "subagent_update" && this.subagents) {
      const childId = string(update.sessionId);
      if (!childId || childId === this.root || childId === id) throw new Error("invalid ACP child session ancestry");
      const existing = this.children.get(childId);
      if (existing && existing.parentId !== id) throw new Error("ACP child session changed parent");
      const child = existing ?? { id: childId, parentId: id, canCancel: false };
      if ("title" in update) child.title = string(update.title);
      if ("state" in update) {
        child.state = string(object(update.state).state);
        child.stopReason = string(object(update.state).stopReason);
        if (child.state === "idle") this.flush(childId);
      }
      if ("capabilities" in update) child.canCancel = typeof object(update.capabilities).cancel === "object" && object(update.capabilities).cancel !== null;
      this.children.set(childId, child);
      this.event(childId, "message", `Subagent ${child.title ?? childId}: ${child.state ?? "unconfirmed"}`);

    } else if (variant === "tool_call" || variant === "tool_call_update") {
      const toolCallId = string(update.toolCallId);
      if (!toolCallId) return;
      const known = this.tools.get(id) ?? new Map();
      this.tools.set(id, known);
      const details = this.toolDetails(id, update);
      const kind = string(details.kind) ?? "other";
      const title = string(details.title) ?? kind;
      const content = rows(update.content);
      for (const ref of content.filter(item => item.type === "session")) {
        const child = this.children.get(String(ref.sessionId));
        if (child?.parentId === id) child.toolCallId = toolCallId;
      }
      const paths = content.filter(item => item.type === "diff").map(item => string(item.path)).filter(Boolean);
      // Preserve proof of non-execution without recording raw tool output or mistaking network failures for denials.
      const claude = object(object(update._meta).claudeCode);
      const refused = update.status === "failed" && (claude.nonExecutionKind === "permission-rule" ||
        content.some(block => /No such tool available: (Bash|WebFetch)\. \1 is disabled for this session/.test(string(object(block.content).text) ?? "")));
      const data = { toolCallId, paths, ...(refused && { permissionDenied: true }) };
      if (variant === "tool_call") this.event(id, "tool.started", title, data, kind);
      if (update.status === "completed" || update.status === "failed") {
        this.event(id, update.status === "failed" ? "error" : "tool.completed", title, data, kind);
        known.delete(toolCallId);
      } else known.set(toolCallId, details);
    } else if (variant === "available_commands_update") {
      const availableCommands = rows(update.availableCommands).filter(c => string(c.name)).map(c => ({
        name: String(c.name).slice(0, 256), description: (string(c.description) ?? "").slice(0, 2048),
        ...(string(object(c.input).hint) && { input: { hint: String(object(c.input).hint).slice(0, 1024) } }),
      }));
      this.event(id, "message", "Available commands updated", { availableCommands });
    } else if (variant === "plan" || variant === "plan_update" || variant === "plan_removed") {
      this.event(id, "message", "Agent plan updated", { planId: string(update.planId), plan: rows(update.entries).map(entry => ({
        content: string(entry.content)?.slice(0, 2048), priority: string(entry.priority), status: string(entry.status),
      })) });
    } else if (variant === "usage_update") {
      const { used, size } = update;
      if (typeof used !== "number" || !Number.isSafeInteger(used) || used < 0 ||
          typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return;
      const previous = this.usage.get(id);
      const { amount, currency } = object(update.cost);
      const cost = typeof amount === "number" && Number.isFinite(amount) && amount >= 0 &&
        typeof currency === "string" && currency.trim() && currency.length <= 64 ? { amount, currency } : previous?.cost;
      this.usage.set(id, { used, size, ...(cost && { cost }) });
      this.pendingUsage.add(id);
    } else if (variant === "notice") {
      const severity = string(update.severity);
      this.event(id, severity === "error" ? "error" : "message",
        [string(update.title), string(update.description)].filter(Boolean).join(" · ") || "Agent notice", { severity });
    } else {
      this.event(id, "raw", string(variant) ?? "Unknown ACP update");
    }
  }
}
