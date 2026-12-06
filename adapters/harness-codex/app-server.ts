import { posix, win32 } from "node:path";
import type {
  AgentEvent, AgentInteraction, AgentInteractionResponse, AgentQuestion, HarnessExecutionRequest,
  RuntimeAdapter, SessionHandle, SessionStatus,
} from "../../packages/contracts/index.ts";
import { newId, nowIso } from "../../packages/common/canonical.ts";
import { AGENT_CANCELLED_TURN, renderTaskBrief } from "../harness-common/base.ts";
import { JsonRpcPeer, type JsonObject, type RpcId } from "../harness-common/jsonrpc.ts";

import { CodexReview, type CodexSkillBindings } from "./bindings.ts";

const object = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
const string = (value: unknown) => typeof value === "string" ? value : undefined;
const textInput = (text: string) => [{ type: "text", text, text_elements: [] }];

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
  private readonly peer: JsonRpcPeer;
  private turnId?: string;
  private nativeReview?: CodexReview;
  private reviewInstructions = "";
  private replacingReview?: string;
  private reviewDelegate?: string;
  private reportOutput?: string;
  private interactions = new Map<string, PendingInteraction>();
  private fileChanges = new Map<string, string[]>();
  private log: AgentEvent[] = [];
  private waiters: (() => void)[] = [];
  private readonly cwd: string;
  private readonly docker: boolean;
  private readonly review: boolean;

  constructor(private req: HarnessExecutionRequest & { codexSkills?: CodexSkillBindings; studioTools?: readonly { mcpName: string }[] }, private adapter: RuntimeAdapter) {
    this.peer = new JsonRpcPeer({
      name: "Codex App Server",
      write: line => this.adapter.writeInput!(this.req.runtime, line),
      onRequest: (id, method, params) => this.handleRequest(id, method, params),
      onNotification: (method, params) => this.handleNotification(method, params),
    });
    this.docker = (req.runtime.executionRuntime ?? req.runtime.runtime) === "docker";
    this.review = req.runtime.readOnlySource === true;
    this.cwd = req.runtime.workdir ?? (this.docker ? "/workspace" : req.runtime.workspacePath);
    if (this.review && req.codexSkills?.review) {
      if (req.runtime.runtime === "native" && !req.runtime.enforcedReadOnlySource) throw new Error("Codex review requires the native runtime’s read-only sandbox");
      this.nativeReview = new CodexReview(this.cwd, req.runtime.workspacePath, req.execution.source.baselineCommit);
    }
  }

  private event(type: AgentEvent["type"], text?: string, data?: unknown, tool?: string) {
    this.log.push({ type, at: nowIso(), text, data, tool });
    this.waiters.splice(0).forEach(wake => wake());
  }

  /** Older App Servers rely on the direct initialize/list probe that precedes launch. */
  private async verifyCatalog(expected: string[]) {
    let status: JsonObject;
    try {
      status = await this.peer.call("mcpServerStatus/list", { threadId: this.handle.providerSessionRef, limit: 100, detail: "toolsAndAuthOnly" }, 30_000);
    } catch (error) {
      if (error instanceof Error && /method not found|unknown method|unsupported method/i.test(error.message)) return;
      throw new Error("Studio tool preflight failed to query Codex MCP status");
    }
    const servers = Array.isArray(status.data) ? status.data : [];
    const server = object(servers[0]);
    const names = Object.keys(object(server.tools));
    if (status.nextCursor || servers.length !== 1 || server.name !== "studio" || server.toolsError ||
        names.length !== expected.length || expected.some(name => !names.includes(name))) {
      throw new Error("Studio tool preflight failed: Codex MCP catalog differs from the approved manifest");
    }
  }

  async start() {
    if (!this.adapter.writeInput) throw new Error("runtime does not support Codex App Server input");
    try {
      const process = await this.adapter.launch(this.req.runtime, this.req.launch, (stream, line) => {
        if (stream === "stdout") this.peer.receive(line);
      }, code => this.finish(code));
      this.handle.pid = process.pid;
      await this.peer.call("initialize", {
        clientInfo: { name: "dev_studio", title: "Dev Studio", version: "1.0.0" },
        capabilities: { experimentalApi: true },
      });
      await this.peer.notify("initialized");
      // Native approvals can review a command rule, but cannot request a sandbox escape.
      // Docker approvals are bounded by the independently enforced container and egress policy.
      const policy = this.review ? "never" : this.docker ? "on-request" : { granular: {
        sandbox_approval: false, rules: true, skill_approval: false, request_permissions: false, mcp_elicitations: false,
      } };
      const { thread } = await this.peer.call("thread/start", {
        // review/start has no externalSandbox override. As with codex exec, the outer runtime enforces
        // a read-only checkout for the whole process tree. A nested Seatbelt/bwrap cannot run inside it.
        cwd: this.cwd, sandbox: this.nativeReview ? "danger-full-access" : this.review ? "read-only" : "workspace-write",
        approvalPolicy: policy, approvalsReviewer: "user", ephemeral: true,
        ...(this.nativeReview && { experimentalRawEvents: true }),
      });
      this.handle.providerSessionRef = string(object(thread).id);
      if (!this.handle.providerSessionRef) throw new Error("Codex App Server returned no thread ID");
      if (this.req.studioTools?.length) await this.verifyCatalog(this.req.studioTools.map(t => t.mcpName));
      this.event("session.started", "Codex App Server session", { integration: "codex.app-server" });
      // rendered once on the control plane (renderDispatchBrief); a review asks for the report in the final reply
      const rendered = this.req.context.renderedBrief;
      const prompt = rendered ? (this.review ? rendered.replyText ?? rendered.text : rendered.text) : renderTaskBrief(this.req.context, this.review ? "reply" : "file");
      const skills = await this.req.codexSkills?.inputs(this.peer, this.cwd) ?? [];
      if (this.nativeReview) this.reviewInstructions = `Review the approved snapshot ${this.req.execution.source.baselineCommit}. Read the selected source files before reporting.\n\n${prompt}`;
      const { turn } = this.nativeReview ? await this.startReview() : await this.peer.call("turn/start", {
        threadId: this.handle.providerSessionRef, input: [...textInput(prompt), ...skills],
        // The outer runtime enforces read-only source access and avoids a nested sandbox.
        ...(this.docker || this.review ? { sandboxPolicy: { type: "externalSandbox", networkAccess: "restricted" } } : {}),
      });
      if (this.nativeReview) this.req.codexSkills?.recordReview(false);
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

  private startReview() {
    return this.peer.call("review/start", {
      threadId: this.handle.providerSessionRef, delivery: "inline",
      target: { type: "custom", instructions: this.reviewInstructions },
    });
  }

  private handleNotification(method: string, params: JsonObject) {
    if (params.threadId !== this.handle.providerSessionRef || !this.handle.providerSessionRef) return;
    if (method === "turn/started") {
      // The review delegate announces its own interruptible ID; notifications and the final result use the parent ID.
      if (this.nativeReview) this.reviewDelegate = string(object(params.turn).id);
      else this.turnId ??= string(object(params.turn).id);
    }
    if (method === "serverRequest/resolved") {
      const pending = [...this.interactions.values()].find(entry => entry.rpcId === params.requestId);
      if (pending) this.resolveInteraction(pending.request.id);
    }
    if (method === "turn/completed" && object(params.turn).id === this.turnId) {
      const turn = object(params.turn);
      if (this.replacingReview && this.replacingReview === this.turnId && this.status === "running") return;
      // Only a Studio-requested cancel (cancel() sets the status first) is a cancellation. A turn that Codex
      // interrupted on its own is a failure, which the engine verifies and may retry.
      if (this.status !== "cancelled") this.status = turn.status === "completed" ? "completed" : "failed";
      if (this.status === "failed") {
        this.event("error", turn.status === "interrupted" ? AGENT_CANCELLED_TURN : string(object(turn.error).message) ?? "Codex turn failed");
      }
      this.closing = true;
      this.clearInteractions();
      void this.adapter.writeInput!(this.req.runtime, null).catch(() => this.adapter.terminate(this.req.runtime).catch(() => {}));
    }
    if (params.turnId !== this.turnId || !this.turnId) return;
    if (method === "rawResponseItem/completed" && this.nativeReview) this.nativeReview.capture(object(params.item));
    if (method === "item/started" || method === "item/completed") {
      const item = object(params.item);
      const phase = method === "item/started" ? "tool.started" : "tool.completed";
      if (item.type === "fileChange") {
        const paths = Array.isArray(item.changes) ? item.changes.flatMap(entry => string(object(entry).path) ?? []) : [];
        if (typeof item.id === "string") this.fileChanges.set(item.id, paths);
        this.event(phase, paths.join(", "), undefined, "file change");
      } else if (item.type === "commandExecution") {
        if (phase === "tool.completed" && item.exitCode === 0 && Array.isArray(item.commandActions)) {
          for (const action of item.commandActions.map(object)) if (action.type === "read") {
            this.req.codexSkills?.recordRead(action.path, this.cwd, nowIso());
            this.nativeReview?.read(action.path);
          }
        }
        this.event(phase, string(item.command), undefined, "command");
      } else if (item.type === "exitedReviewMode" && phase === "tool.completed" && this.nativeReview) {
        this.nativeReview.finish();
        this.req.codexSkills?.recordReview(true);
      } else if (item.type === "agentMessage" && phase === "tool.completed") {
        const text = string(item.text);
        if (this.nativeReview) return;
        if (this.review && (item.phase == null || item.phase === "final_answer")) this.reportOutput = text;
        else this.event("message", text);
      }
    }
  }

  private handleRequest(rpcId: RpcId, method: string, params: JsonObject) {
    const answer = (result: object) => { void this.peer.respond(rpcId, result).catch(() => {}); };
    const reject = () => { void this.peer.reject(rpcId, -32601, "Request is unavailable in this execution").catch(() => {}); };
    if (!this.turnId || this.closing || params.threadId !== this.handle.providerSessionRef ||
        (params.turnId !== this.turnId && (!this.reviewDelegate || params.turnId !== this.reviewDelegate)) || this.interactions.size >= 32) { reject(); return; }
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
      await this.peer.respond(entry.rpcId, result);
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
    if (this.nativeReview) {
      if (this.replacingReview) throw new Error("Codex review is already restarting");
      this.replacingReview = this.turnId;
      try {
        // Codex rejects turn/steer during review. Restart on the same thread with the approved target and instruction.
        await this.peer.call("turn/interrupt", { threadId: this.handle.providerSessionRef, turnId: this.reviewDelegate ?? this.turnId });
        if (this.done || this.status !== "running") throw new Error("Codex review ended during steering");
        this.clearInteractions();
        this.reviewDelegate = undefined;
        this.reviewInstructions += "\n\nAdditional instruction: " + instruction;
        // review/start runs a delegate that cannot request user input. Continue on the interactive parent when
        // the locked binding permits the brief. A native-required review must restart as another native review.
        this.turnId = undefined;
        if (this.req.codexSkills!.steerReviewFromBrief()) this.nativeReview = undefined;
        else this.nativeReview = new CodexReview(this.cwd, this.req.runtime.workspacePath, this.req.execution.source.baselineCommit);
        const result = this.nativeReview ? await this.startReview() : await this.peer.call("turn/start", {
          threadId: this.handle.providerSessionRef, input: textInput(this.reviewInstructions),
          sandboxPolicy: { type: "externalSandbox", networkAccess: "restricted" },
        });
        this.turnId = string(object(result.turn).id);
        if (!this.turnId) throw new Error("Codex App Server returned no review turn ID");
        return;
      } catch (error) {
        await this.adapter.terminate(this.req.runtime).catch(() => {});
        throw error;
      } finally { this.replacingReview = undefined; }
    }
    const result = await this.peer.call("turn/steer", {
      threadId: this.handle.providerSessionRef, expectedTurnId: this.turnId, input: textInput(instruction),
    });
    if (result.turnId !== this.turnId) throw new Error("Codex did not accept steering for this turn");
  }

  async cancel() {
    this.status = "cancelled";
    this.clearInteractions();
    if (!this.done && !this.closing && this.turnId) {
      await this.peer.call("turn/interrupt", { threadId: this.handle.providerSessionRef, turnId: this.reviewDelegate ?? this.turnId }).catch(() => {});
    }
    if (!this.done) await this.adapter.terminate(this.req.runtime);
  }

  async result(): Promise<SessionStatus> {
    if (this.nativeReview && this.status === "completed") this.reportOutput = await this.nativeReview.report();
    return this.inspect();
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
    this.peer.close();
    this.done = true;
    this.event(this.status === "completed" ? "completed" : "message", `Codex turn ${this.status}`);
  }
}
