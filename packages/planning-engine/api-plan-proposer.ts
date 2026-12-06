import type { ModelProvider } from "../contracts/index.ts";
import { scrubSecrets } from "../persistence/secrets.ts";
import type { PlanProposal, PlanProposer, PlanProposerInput } from "./plan-proposer.ts";

/**
 * wave3-B3: plan proposers that call a model API directly (docs/runtime-expansion-plan.md "Which APIs to add", Phase 3).
 *
 * They get exactly what the harness proposer's prompt carries (the versioned planning prompt, rendered from the scoped
 * snapshot's request and file list) and nothing else: no tools, no file contents, no checkout. The reply goes through the
 * same parsing and `plan-validation.ts` in the model supervisor. The key is handed in by the controller for one request,
 * sent only in the provider's auth header to the connection's origin, and scrubbed from every message these classes make.
 */

/** Told to the model beside the planning prompt: the prompt was written for a harness that can read the checkout; this one cannot. */
export const API_PLANNER_SYSTEM = "You plan software work for Dev Studio. You have no tools here: you cannot read files, run commands or browse. "
  + "Plan from the request and the file list in the message alone, and reply with the JSON object it asks for and nothing else.";
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;

/** Known credential shapes. A safety net on top of the exact values Studio holds, not a general scanner. */
const CREDENTIAL_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[secret]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})/g, "[secret]"],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, "[secret]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[secret]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[secret]"],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, "[secret]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[secret]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[secret]"],
  [/\b(authorization\s*[:=]\s*)(?:bearer|basic|token)\s+[^\s"']+/gi, "$1[secret]"],
  // `password=hunter22`, `api_key: 9f8e…`: only values of eight or more characters with a digit, so prose is left alone
  [/\b((?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?)(?=[^\s"'&]*\d)[^\s"'&]{8,}/gi, "$1[secret]"],
  [/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/g, "$1[secret]@"],
];

/**
 * What leaves the controller for a planner, and what is kept as evidence of it: every value Studio holds as a secret is
 * replaced, then anything shaped like a credential. Applied to the prompt before any route sends it and to the reply
 * before it is stored.
 */
export function redactPlanningText(text: string, known: Iterable<string> = []): string {
  let out = scrubSecrets(text, known);
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

export interface ApiPlannerTarget {
  provider: ModelProvider;
  /** the connection's base URL, or the provider's public API; requests go to `<origin>/v1/...` as the probe's do */
  origin: string;
  model: string;
  /** read from the connection for this request; never stored, logged or returned */
  key: string;
  fetcher?: typeof fetch;
  /** other values to keep out of the request and of every message (each secret Studio holds) */
  known?: Iterable<string>;
  maxOutputTokens?: number;
  /** each streamed piece of text, as it arrives */
  onDelta?: (text: string) => void;
}

/** One normalized failure: what a person can do something about. The message never holds the key. */
export class ApiPlanError extends Error {
  constructor(message: string, readonly kind: "auth" | "model" | "rate-limit" | "provider" | "request" | "timeout" | "network" | "protocol" | "refused" | "truncated" | "empty") {
    super(message);
  }
}

interface Collected { text: string; model?: string; id?: string; done: boolean; failure?: ApiPlanError; truncated?: string; refusal?: string }

/** Server-sent events from a fetch body, one parsed `data:` payload at a time. */
async function* serverSentEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const parse = (block: string) => {
    let event: string | undefined; const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    return data.length ? { event, data: data.join("\n") } : undefined;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let at: number;
      while ((at = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at).replace(/^\r?\n\r?\n/, "");
        const parsed = parse(block);
        if (parsed) yield parsed;
      }
    }
    const last = parse(buffer + decoder.decode());
    if (last) yield last;
  } finally {
    reader.releaseLock();
  }
}

abstract class ApiPlanProposer implements PlanProposer {
  constructor(protected readonly target: ApiPlannerTarget) {}
  protected abstract readonly label: string;
  protected abstract readonly path: string;
  protected abstract headers(): Record<string, string>;
  protected abstract body(prompt: string): Record<string, unknown>;
  /** One streamed event into the collected answer. */
  protected abstract onEvent(event: any, into: Collected): void;
  /** A non-streamed JSON answer (a gateway may ignore `stream`). */
  protected abstract fromJson(body: any, into: Collected): void;

  private secrets() { return [this.target.key, ...this.target.known ?? []]; }
  /** A provider message, scrubbed of every secret and cut short. */
  protected clean(text: unknown): string {
    return redactPlanningText(String(text ?? ""), this.secrets()).replace(/\s+/g, " ").trim().slice(0, 300);
  }
  private name() { return this.target.provider === "anthropic" ? "Anthropic" : "OpenAI"; }

  private statusError(status: number, detail: string): ApiPlanError {
    const said = detail ? `: ${detail}` : "";
    if (status === 401 || status === 403) return new ApiPlanError(`${this.name()} did not accept the connection's key (HTTP ${status})${said}`, "auth");
    if (status === 404) return new ApiPlanError(`${this.name()} has no model ${this.target.model} for this key, or the ${this.label} endpoint is missing (HTTP 404)${said}`, "model");
    if (status === 429) return new ApiPlanError(`${this.name()} is rate limiting this key or its quota is used up (HTTP 429)${said}`, "rate-limit");
    if (status === 408 || status === 504) return new ApiPlanError(`${this.name()} timed out (HTTP ${status})${said}`, "timeout");
    if (status >= 500) return new ApiPlanError(`${this.name()} is unavailable (HTTP ${status})${said}`, "provider");
    return new ApiPlanError(`${this.name()} refused the planning request (HTTP ${status})${said}`, "request");
  }

  async propose(input: Pick<PlanProposerInput, "prompt" | "timeoutMs">): Promise<PlanProposal> {
    const prompt = redactPlanningText(input.prompt, this.secrets());
    const fetcher = this.target.fetcher ?? fetch;
    const seconds = Math.round(input.timeoutMs / 1000);
    const timedOut = (e: any) => e?.name === "TimeoutError" || e?.name === "AbortError";
    const signal = AbortSignal.timeout(input.timeoutMs);
    let response: Response;
    try {
      response = await fetcher(`${this.target.origin}${this.path}`, { method: "POST", redirect: "error", signal,
        headers: { ...this.headers(), "content-type": "application/json", accept: "text/event-stream, application/json" },
        body: JSON.stringify(this.body(prompt)) });
    } catch (e: any) {
      if (timedOut(e)) throw new ApiPlanError(`the model did not answer within ${seconds} seconds`, "timeout");
      throw new ApiPlanError(`could not reach ${new URL(this.target.origin).host} (${this.clean(e?.cause?.message ?? e?.message ?? e)})`, "network");
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let detail = text;
      try { const json = JSON.parse(text); detail = json?.error?.message ?? json?.message ?? text; } catch { /* not JSON */ }
      throw this.statusError(response.status, this.clean(detail));
    }
    const into: Collected = { text: "", done: false };
    try {
      if ((response.headers.get("content-type") ?? "").includes("text/event-stream") && response.body) {
        for await (const { data } of serverSentEvents(response.body)) {
          if (data === "[DONE]") break;
          let event: any;
          try { event = JSON.parse(data); } catch { throw new ApiPlanError(`${this.label} sent an event that is not JSON`, "protocol"); }
          const before = into.text.length;
          this.onEvent(event, into);
          if (into.text.length > before) this.target.onDelta?.(into.text.slice(before));
          if (into.failure) throw into.failure;
          if (into.done) break;
        }
        if (!into.done) throw new ApiPlanError(`the ${this.label} stream ended before the answer was complete`, "protocol");
      } else {
        let json: any;
        try { json = await response.json(); } catch (e: any) {
          if (timedOut(e)) throw e;
          throw new ApiPlanError(`${this.label} answered with something that is not JSON`, "protocol");
        }
        this.fromJson(json, into);
        if (into.failure) throw into.failure;
      }
    } catch (e: any) {
      if (e instanceof ApiPlanError) throw e;
      if (timedOut(e)) throw new ApiPlanError(`the model did not answer within ${seconds} seconds`, "timeout");
      throw new ApiPlanError(`the ${this.label} answer could not be read (${this.clean(e?.message ?? e)})`, "network");
    }
    if (into.truncated) throw new ApiPlanError(`the answer was cut off (${into.truncated}) before the plan was complete`, "truncated");
    if (!into.text.trim()) {
      throw into.refusal ? new ApiPlanError(`the model declined to plan: ${this.clean(into.refusal)}`, "refused") : new ApiPlanError("the model sent an empty answer", "empty");
    }
    const reportedModel = into.model ? this.clean(into.model).slice(0, 120) : undefined;
    return { raw: into.text, via: `${this.target.provider} ${this.label} (${reportedModel ?? this.target.model})`, ...(reportedModel && { reportedModel }) };
  }
}

/**
 * OpenAI Responses API: `POST /v1/responses` with `instructions`, `input`, `stream: true`, `store: false` and no `tools`.
 * Streamed answers arrive as `response.output_text.delta` events and end with `response.completed`.
 */
export class ResponsesPlanProposer extends ApiPlanProposer {
  protected readonly label = "Responses API";
  protected readonly path = "/v1/responses";
  protected headers() { return { authorization: `Bearer ${this.target.key}` }; }
  protected body(prompt: string) {
    return { model: this.target.model, instructions: API_PLANNER_SYSTEM, input: prompt, stream: true, store: false,
      max_output_tokens: this.target.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS };
  }
  private outputText(response: any): string {
    return (Array.isArray(response?.output) ? response.output : []).filter((item: any) => item?.type === "message")
      .flatMap((item: any) => Array.isArray(item.content) ? item.content : []).filter((part: any) => part?.type === "output_text")
      .map((part: any) => String(part.text ?? "")).join("");
  }
  private refusalText(response: any): string | undefined {
    return (Array.isArray(response?.output) ? response.output : []).flatMap((item: any) => Array.isArray(item?.content) ? item.content : [])
      .find((part: any) => part?.type === "refusal")?.refusal;
  }
  private finish(response: any, into: Collected) {
    into.model = response?.model ?? into.model; into.id = response?.id ?? into.id;
    if (!into.text) into.text = this.outputText(response);
    into.refusal ??= this.refusalText(response);
    if (response?.status === "incomplete") into.truncated = String(response?.incomplete_details?.reason ?? "incomplete");
    if (response?.status === "failed") into.failure = new ApiPlanError(`the Responses API reported a failure: ${this.clean(response?.error?.message ?? "no reason given")}`, "provider");
  }
  protected onEvent(event: any, into: Collected) {
    switch (event?.type) {
      case "response.created": case "response.in_progress": into.model = event.response?.model ?? into.model; into.id = event.response?.id ?? into.id; break;
      case "response.output_text.delta": into.text += String(event.delta ?? ""); break;
      case "response.refusal.delta": into.refusal = (into.refusal ?? "") + String(event.delta ?? ""); break;
      case "response.completed": this.finish(event.response, into); into.done = true; break;
      case "response.incomplete": this.finish(event.response, into); into.truncated ??= "incomplete"; into.done = true; break;
      case "response.failed": this.finish(event.response, into); into.failure ??= new ApiPlanError("the Responses API reported a failure", "provider"); break;
      case "error": into.failure = new ApiPlanError(`the Responses API reported an error: ${this.clean(event.message ?? event.error?.message ?? event.code ?? "no reason given")}`, "provider"); break;
      default: break; // reasoning, output item and content part events carry nothing the plan needs
    }
  }
  protected fromJson(body: any, into: Collected) { this.finish(body, into); into.done = true; }
}

/**
 * Anthropic Messages API: `POST /v1/messages` with `system`, one user message, `max_tokens`, `stream: true` and no `tools`.
 * Streamed answers arrive as `content_block_delta` events with `text_delta`, and end with `message_stop`.
 */
export class MessagesPlanProposer extends ApiPlanProposer {
  protected readonly label = "Messages API";
  protected readonly path = "/v1/messages";
  protected headers() { return { "x-api-key": this.target.key, "anthropic-version": "2023-06-01" }; }
  protected body(prompt: string) {
    return { model: this.target.model, system: API_PLANNER_SYSTEM, messages: [{ role: "user", content: prompt }],
      max_tokens: this.target.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS, stream: true };
  }
  private stop(reason: unknown, into: Collected) {
    if (reason === "max_tokens") into.truncated = "max_tokens";
    if (reason === "refusal") into.refusal ??= "the model stopped with a refusal";
  }
  protected onEvent(event: any, into: Collected) {
    switch (event?.type) {
      case "message_start": into.model = event.message?.model ?? into.model; into.id = event.message?.id ?? into.id; break;
      case "content_block_delta": if (event.delta?.type === "text_delta") into.text += String(event.delta.text ?? ""); break;
      case "message_delta": this.stop(event.delta?.stop_reason, into); break;
      case "message_stop": into.done = true; break;
      case "error": into.failure = new ApiPlanError(`the Messages API reported an error: ${this.clean(event.error?.message ?? event.error?.type ?? "no reason given")}`,
        event.error?.type === "overloaded_error" ? "provider" : event.error?.type === "rate_limit_error" ? "rate-limit" : "provider"); break;
      default: break; // ping, content_block_start and content_block_stop carry nothing the plan needs
    }
  }
  protected fromJson(body: any, into: Collected) {
    if (body?.type === "error") { into.failure = new ApiPlanError(`the Messages API reported an error: ${this.clean(body.error?.message ?? "no reason given")}`, "provider"); return; }
    into.model = body?.model; into.id = body?.id;
    into.text = (Array.isArray(body?.content) ? body.content : []).filter((part: any) => part?.type === "text").map((part: any) => String(part.text ?? "")).join("");
    this.stop(body?.stop_reason, into);
    into.done = true;
  }
}

/** The proposer for a connection's provider API. */
export function apiPlanProposer(target: ApiPlannerTarget): ApiPlanProposer {
  return target.provider === "anthropic" ? new MessagesPlanProposer(target) : new ResponsesPlanProposer(target);
}
/** The API family a provider's planning route uses, in words. */
export const plannerApiLabel = (provider: ModelProvider) => provider === "anthropic" ? "Messages API" : "Responses API";
