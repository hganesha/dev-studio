import { posix, win32 } from "node:path";
import type {
  AgentEvent, AgentInteraction, AgentInteractionResponse, AgentQuestion, HarnessExecutionRequest,
  RuntimeAdapter, SessionHandle, SessionStatus,
} from "../../packages/contracts/index.ts";
import { newId, nowIso } from "../../packages/common/canonical.ts";
import { renderTaskBrief } from "../harness-common/base.ts";

type JsonObject = Record<string, unknown>;
type RpcId = number | string;
const object = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
const string = (value: unknown) => typeof value === "string" ? value : undefined;
const validId = (value: unknown): value is RpcId => typeof value === "string" || typeof value === "number";
const textInput = (text: string) => [{ type: "text", text, text_elements: [] }];

interface RpcWaiter {
  resolve(result: JsonObject): void;
  reject(error: Error): void;
  timeout: NodeJS.Timeout;
}
interface PendingInteraction {
  rpcId: RpcId;
  request: AgentInteraction;
  answering?: boolean;
}

function inside(root: string, location: string) {
  const path = posix.isAbsolute(root) ? posix : win32;
  const local = path.relative(root, path.resolve(root, location));
  return !path.isAbsolute(local) && local !== ".." && !local.startsWith(".." + path.sep);
}

function parseQuestions(value: unknown): AgentQuestion[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 3) return;
  const questions: AgentQuestion[] = [];
  for (const raw of value) {
    const question = object(raw);
    const id = string(question.id), header = string(question.header), body = string(question.question);
    if (!id || id.length > 128 || header === undefined || !body || question.isSecret === true || questions.some(q => q.id === id)) return;
    const options = Array.isArray(question.options) ? question.options.map(entry => {
      const { label, description } = object(entry);
      return { label: string(label) ?? "", description: string(description) ?? "" };
    }).filter(option => option.label) : [];
    questions.push({ id, header, question: body, options, allowOther: question.isOther === true || !options.length });
  }
  return questions;
}

/** One App Server process, thread, and active turn per execution attempt. */
export class CodexAppSession {
  readonly handle: SessionHandle = { sessionId: newId("SES"), harness: "codex", interactive: true };
  private status: SessionStatus["state"] = "running";
  private done = false;
  private closing = false;
  private nextRequest = 0;
  private turnId?: string;
  private reportOutput?: string;
  private requests = new Map<number, RpcWaiter>();
  private interactions = new Map<string, PendingInteraction>();
  private fileChanges = new Map<string, string[]>();
  private log: AgentEvent[] = [];
  private waiters: (() => void)[] = [];
  private readonly cwd: string;
  private readonly docker: boolean;
  private readonly review: boolean;

  constructor(private req: HarnessExecutionRequest, private adapter: RuntimeAdapter) {
    this.docker = (req.runtime.executionRuntime ?? req.runtime.runtime) === "docker";
    this.review = req.runtime.readOnlySource === true;
    this.cwd = req.runtime.workdir ?? (this.docker ? "/workspace" : req.runtime.workspacePath);
  }

  private event(type: AgentEvent["type"], text?: string, data?: unknown, tool?: string) {
    this.log.push({ type, at: nowIso(), text, data, tool });
    this.waiters.splice(0).forEach(wake => wake());
  }

  private async write(message: object) {
    if (!this.adapter.writeInput) throw new Error("runtime cannot send interactive process input");
    await this.adapter.writeInput(this.req.runtime, JSON.stringify(message) + "\n");
  }

  private async call(method: string, params: JsonObject) {
    if (this.done || this.closing) throw new Error("Codex App Server session has ended");
    const id = this.nextRequest++;
    const result = new Promise<JsonObject>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error(`Codex App Server did not answer ${method}`));
      }, 15_000);
      this.requests.set(id, { resolve, reject, timeout });
    });
    void this.write({ id, method, params }).catch(error => this.settle(id, {}, error));
    return result;
  }

  private settle(id: number, result: JsonObject, error?: Error) {
    const waiter = this.requests.get(id);
    if (!waiter) return;
    this.requests.delete(id);
    clearTimeout(waiter.timeout);
    if (error) waiter.reject(error);
    else waiter.resolve(result);
  }

  async start() {
    if (!this.adapter.writeInput) throw new Error("runtime does not support Codex App Server input");
    try {
      const process = await this.adapter.launch(this.req.runtime, this.req.launch, (stream, line) => {
        if (stream === "stdout") this.receive(line);
      }, code => this.finish(code));
      this.handle.pid = process.pid;
      await this.call("initialize", {
        clientInfo: { name: "dev_studio", title: "Dev Studio", version: "1.0.0" },
        capabilities: { experimentalApi: true },
      });
      await this.write({ method: "initialized" });
      // Native approvals can review a command rule, but cannot request a sandbox escape.
      // Docker approvals are bounded by the independently enforced container and egress policy.
      const policy = this.review ? "never" : this.docker ? "on-request" : { granular: {
        sandbox_approval: false, rules: true, skill_approval: false, request_permissions: false, mcp_elicitations: false,
      } };
      const { thread } = await this.call("thread/start", {
        cwd: this.cwd, sandbox: this.review ? "read-only" : "workspace-write",
        approvalPolicy: policy, approvalsReviewer: "user", ephemeral: true,
      });
      this.handle.providerSessionRef = string(object(thread).id);
      if (!this.handle.providerSessionRef) throw new Error("Codex App Server returned no thread ID");
      this.event("session.started", "Codex App Server session", { integration: "App Server (JSON-RPC)" });
      // rendered once on the control plane (renderDispatchBrief); a review asks for the report in the final reply
      const rendered = this.req.context.renderedBrief;
      const prompt = rendered ? (this.review ? rendered.replyText ?? rendered.text : rendered.text) : renderTaskBrief(this.req.context, this.review ? "reply" : "file");
      const { turn } = await this.call("turn/start", {
        threadId: this.handle.providerSessionRef, input: textInput(prompt),
        // The outer runtime enforces read-only source access and avoids a nested sandbox.
        ...(this.docker || this.review ? { sandboxPolicy: { type: "externalSandbox", networkAccess: "restricted" } } : {}),
      });
      if (!this.closing && !this.done) this.turnId ??= string(object(turn).id);
      if (!this.turnId && !this.closing && !this.done) throw new Error("Codex App Server returned no turn ID");
      return this.handle;
    } catch (error) {
      this.status = "failed";
      this.finish();
      await this.adapter.terminate(this.req.runtime).catch(() => {});
      throw error;
    }
  }

  private receive(line: string) {
    if (this.done || line.length > 1024 * 1024) return;
    let message: JsonObject;
    try { message = object(JSON.parse(line)); } catch { return; }
    const method = string(message.method);
    if (!method && typeof message.id === "number") {
      const error = message.error ? new Error(string(object(message.error).message) ?? "Codex App Server request failed") : undefined;
      this.settle(message.id, object(message.result), error);
      return;
    }
    if (!method) return;
    const params = object(message.params);
    if (validId(message.id)) {
      this.handleRequest(message.id, method, params);
      return;
    }
    if (params.threadId !== this.handle.providerSessionRef || !this.handle.providerSessionRef) return;
    if (method === "turn/started") this.turnId ??= string(object(params.turn).id);
    if (method === "serverRequest/resolved") {
      const pending = [...this.interactions.values()].find(entry => entry.rpcId === params.requestId);
      if (pending) this.resolveInteraction(pending.request.id);
    }
    if (method === "turn/completed" && object(params.turn).id === this.turnId) {
      const turn = object(params.turn);
      if (this.status !== "cancelled") this.status = turn.status === "completed" ? "completed" : turn.status === "interrupted" ? "cancelled" : "failed";
      if (this.status === "failed") this.event("error", string(object(turn.error).message) ?? "Codex turn failed");
      this.closing = true;
      this.clearInteractions();
      void this.adapter.writeInput!(this.req.runtime, null).catch(() => this.adapter.terminate(this.req.runtime).catch(() => {}));
    }
    if (params.turnId !== this.turnId || !this.turnId) return;
    if (method === "item/started" || method === "item/completed") {
      const item = object(params.item);
      const phase = method === "item/started" ? "tool.started" : "tool.completed";
      if (item.type === "fileChange") {
        const paths = Array.isArray(item.changes) ? item.changes.flatMap(entry => string(object(entry).path) ?? []) : [];
        if (typeof item.id === "string") this.fileChanges.set(item.id, paths);
        this.event(phase, paths.join(", "), undefined, "file change");
      } else if (item.type === "commandExecution") {
        this.event(phase, string(item.command), undefined, "command");
      } else if (item.type === "agentMessage" && phase === "tool.completed") {
        const text = string(item.text);
        if (this.review && (item.phase == null || item.phase === "final_answer")) this.reportOutput = text;
        else this.event("message", text);
      }
    }
  }

  private handleRequest(rpcId: RpcId, method: string, params: JsonObject) {
    const answer = (result: object) => { void this.write({ id: rpcId, result }).catch(() => {}); };
    const reject = () => { void this.write({ id: rpcId, error: { code: -32601, message: "Request is unavailable in this execution" } }).catch(() => {}); };
    if (!this.turnId || this.closing || params.threadId !== this.handle.providerSessionRef ||
        params.turnId !== this.turnId || this.interactions.size >= 32) { reject(); return; }
    if ([...this.interactions.values()].some(entry => entry.rpcId === rpcId)) return;
    const id = newId("INPUT");
    let request: AgentInteraction;
    if (method === "item/tool/requestUserInput") {
      const questions = parseQuestions(params.questions);
      if (!questions) { answer({ answers: {} }); return; }
      request = { id, kind: "question", questions };
    } else if (method === "item/commandExecution/requestApproval") {
      const command = string(params.command), cwd = string(params.cwd);
      // Never turn a tool approval into a managed-network grant or a permissions amendment.
      if (this.review || !command || !cwd || !inside(this.cwd, cwd) || params.networkApprovalContext || params.additionalPermissions ||
          params.kind && params.kind !== "command") { answer({ decision: "decline" }); return; }
      if (Array.isArray(params.availableDecisions) && !params.availableDecisions.includes("accept")) {
        answer({ decision: "decline" }); return;
      }
      request = { id, kind: "approval", tool: "command", command, reason: string(params.reason) };
    } else if (method === "item/fileChange/requestApproval") {
      const paths = this.fileChanges.get(string(params.itemId) ?? "") ?? [];
      const grant = string(params.grantRoot);
      if (this.review || grant || !paths.length || paths.some(path => !inside(this.cwd, path))) { answer({ decision: "decline" }); return; }
      request = { id, kind: "approval", tool: "file-change", paths, reason: string(params.reason) };
    } else if (method === "item/permissions/requestApproval") {
      answer({ permissions: {}, scope: "turn" });
      return;
    } else { reject(); return; }
    this.interactions.set(id, { rpcId, request });
    this.event("interaction.requested", undefined, request);
  }

  pending() { return [...this.interactions.values()].map(entry => entry.request); }

  async respond(id: string, response: AgentInteractionResponse) {
    const entry = this.interactions.get(id);
    if (!entry || this.closing || this.done || entry.answering || entry.request.kind !== response.kind) {
      throw new Error("interaction is no longer pending in this execution");
    }
    let result: object;
    if (response.kind === "approval") {
      if (response.decision !== "approve" && response.decision !== "deny") throw new Error("decision must be approve or deny");
      result = { decision: response.decision === "approve" ? "accept" : "decline" };
    } else if (entry.request.kind === "question") {
      const answers = object(response.answers);
      const questions = entry.request.questions;
      if (Object.keys(answers).length !== questions.length || questions.some(q => !Object.hasOwn(answers, q.id))) {
        throw new Error("reply must answer each pending question");
      }
      result = { answers: Object.fromEntries(questions.map(q => {
        const value = string(answers[q.id])?.trim();
        if (!value || value.length > 8000 || !q.allowOther && !q.options.some(option => option.label === value)) {
          throw new Error("provide an allowed answer of 1 to 8000 characters for each question");
        }
        return [q.id, { answers: [value] }];
      })) };
    } else throw new Error("incorrect interaction type");
    entry.answering = true;
    try {
      await this.write({ id: entry.rpcId, result });
      this.resolveInteraction(id);
    } catch (error) {
      entry.answering = false;
      throw error;
    }
  }

  private resolveInteraction(id: string) {
    if (this.interactions.delete(id)) this.event("interaction.resolved", undefined, { id });
  }

  private clearInteractions() {
    for (const id of this.interactions.keys()) this.resolveInteraction(id);
  }

  async steer(instruction: string) {
    if (!this.turnId || this.status !== "running" || this.closing) throw new Error("Codex has no active turn");
    const result = await this.call("turn/steer", {
      threadId: this.handle.providerSessionRef, expectedTurnId: this.turnId, input: textInput(instruction),
    });
    if (result.turnId !== this.turnId) throw new Error("Codex did not accept steering for this turn");
  }

  async cancel() {
    this.status = "cancelled";
    this.clearInteractions();
    if (!this.done && !this.closing && this.turnId) {
      await this.call("turn/interrupt", { threadId: this.handle.providerSessionRef, turnId: this.turnId }).catch(() => {});
    }
    if (!this.done) await this.adapter.terminate(this.req.runtime);
  }

  inspect(): SessionStatus {
    if (!this.review) return { state: this.status };
    return { state: this.status, reportOutput: this.status === "completed" ? this.reportOutput ?? "" : "" };
  }

  async *events(cursor: number): AsyncIterable<AgentEvent> {
    let index = cursor;
    while (true) {
      while (index < this.log.length) yield this.log[index++];
      if (this.done) return;
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
  }

  private finish(code?: number | null) {
    if (this.done) return;
    this.clearInteractions();
    if (this.status === "running") {
      this.status = "failed";
      this.event("error", `Codex App Server exited before the turn completed${typeof code === "number" ? ` (code ${code})` : ""}`);
    }
    for (const id of this.requests.keys()) this.settle(id, {}, new Error("Codex App Server closed"));
    this.done = true;
    this.event(this.status === "completed" ? "completed" : "message", `Codex turn ${this.status}`);
  }
}
