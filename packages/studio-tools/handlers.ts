import { DEFAULT_PROJECT_ID, type ExecutionPlan, type StudioRequestToolId, type ToolConnection, type ToolDefinition, type ToolInvocation,
  type ToolManifest, type ToolRequestKind, type ToolRequestRecord, type ToolRequestResult } from "../contracts/index.ts";
import { digestOf, nowIso } from "../common/canonical.ts";
import type { OperationalState, OperationalStore } from "../persistence/store.ts";
import { redact } from "../github-app/redact.ts";
import { readCiEvidence, type CiSelector, type ConnectorRead } from "../github-app/ci-tool.ts";
import type { ToolBinding } from "./broker.ts";

/**
 * wave3-B2: Studio tools that ask for something, a pure contract check, and one connection-backed read
 * (docs/workchunk-w3b-merge-requests-planning.md "B2", docs/core-mcp-plan.md "Feedback and requests" and "Managed connectors").
 *
 * The broker has already checked the manifest, lease, fence, runtime, attempt state and call budget before a call gets here,
 * and records the invocation after. A request tool makes one typed record and nothing more: it is journaled before it is
 * handled, deduplicated by attempt, tool and the agent's idempotency key, and an unknown outcome is reconciled from what
 * Studio holds, never sent again. Text from the agent is redacted and bounded before it is stored or recorded.
 */

const MAX_INPUT = 8_192;
const MAX_CI_OUTPUT = 32 * 1024;
const MAX_ERRORS = 20;

/** What the controller lends request tools for one attempt. Without it, request tools refuse. */
export interface ToolRequestServices {
  store: OperationalStore;
  /**
   * Hands an expansion request to the environment's expansion policy. It answers at once with what it can say now and settles
   * the record later: the environment's next revision, a plan change, or a refusal.
   */
  expand(record: ToolRequestRecord): { outcome: "pending" | "refused"; resolution?: "plan-change" | "denied"; reason?: string };
  /** whether an expansion is still being worked on in this process (it is not reconciled while it is) */
  inFlight?(requestId: string): boolean;
  /** connection readers by provider; the GitHub App's sanitized CI evidence by default */
  connectors?: Partial<Record<ToolConnection["provider"], ToolConnector>>;
}
export interface ToolConnector {
  read(input: { state: OperationalState; connection: ToolConnection; executionId: string; selector: CiSelector; known: string[] }): ConnectorRead;
}
const GITHUB_CI: ToolConnector = { read: ({ state, connection, executionId, selector, known }) => readCiEvidence(state, connection, executionId, selector, known) };

declare module "./broker.ts" {
  interface ToolBinding {
    /** wave3-B2: what request tools may do for this attempt (the engine supplies it) */
    requests?: ToolRequestServices;
  }
}

const REQUESTS: Record<StudioRequestToolId, ToolRequestKind> = {
  "package.report_blocker": "blocker", "environment.request_expansion": "expansion", "decision.record": "decision", "feedback.submit": "feedback",
};
/** Tools that need a managed connection, and so a project's approved connection before a step that requires them runs. */
export const CONNECTION_TOOLS: readonly ToolDefinition["id"][] = ["ci.get_results"];
const HANDLED = new Set<string>([...Object.keys(REQUESTS), "contract.validate", ...CONNECTION_TOOLS]);
export const handles = (id: string) => HANDLED.has(id);

class Refused extends Error {
  constructor(message: string, readonly outcome: "denied" | "failed" = "denied") { super(message); }
}

// ───────── a bounded JSON Schema check (the keywords Studio's tool and contract schemas use) ─────────

const KNOWN = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "const", "minLength", "maxLength", "pattern",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minItems", "maxItems", "uniqueItems", "anyOf", "oneOf", "allOf",
  "description", "title", "$schema", "$id", "default", "examples", "format", "$comment"]);
type SchemaError = { path: string; message: string };
const kindOf = (v: unknown) => v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;

/** Keywords Studio does not check: a schema that uses one is refused rather than reported as passed. */
export function uncheckedKeywords(schema: unknown, depth = 0, found = new Set<string>()): Set<string> {
  if (depth > 32 || !schema || typeof schema !== "object") return found;
  if (Array.isArray(schema)) { schema.forEach(s => uncheckedKeywords(s, depth + 1, found)); return found; }
  for (const [k, v] of Object.entries(schema)) {
    if (!KNOWN.has(k)) found.add(k);
    else if (k === "items" && Array.isArray(v)) found.add("items (as a list)");
    else if (k === "properties" && v && typeof v === "object") Object.values(v).forEach(s => uncheckedKeywords(s, depth + 1, found));
    else if (["items", "additionalProperties"].includes(k) || ["anyOf", "oneOf", "allOf"].includes(k)) uncheckedKeywords(v, depth + 1, found);
  }
  return found;
}

export function checkSchema(schema: unknown, value: unknown, path = "$", errors: SchemaError[] = [], depth = 0): SchemaError[] {
  const fail = (message: string) => { if (errors.length < MAX_ERRORS) errors.push({ path, message }); };
  if (depth > 32) { fail("value is nested too deeply"); return errors; }
  if (schema === true || schema === undefined) return errors;
  if (schema === false) { fail("no value is allowed here"); return errors; }
  if (!schema || typeof schema !== "object") return errors;
  const s = schema as Record<string, any>;
  const kind = kindOf(value);
  if (s.type !== undefined) {
    const types: string[] = [s.type].flat();
    if (!types.some(t => t === kind || t === "number" && kind === "integer")) { fail(`expected ${types.join(" or ")}, got ${kind}`); return errors; }
  }
  if (s.enum && !s.enum.some((e: unknown) => digestOf(e) === digestOf(value))) fail(`must be one of ${s.enum.map((e: unknown) => JSON.stringify(e)).join(", ")}`);
  if ("const" in s && digestOf(s.const) !== digestOf(value)) fail(`must be ${JSON.stringify(s.const)}`);
  if (typeof value === "string") {
    const length = [...value].length;
    if (s.minLength !== undefined && length < s.minLength) fail(`must be at least ${s.minLength} characters`);
    if (s.maxLength !== undefined && length > s.maxLength) fail(`must be at most ${s.maxLength} characters`);
    if (typeof s.pattern === "string") {
      let ok = true;
      try { ok = new RegExp(s.pattern, "u").test(value); } catch { fail("the schema's pattern is not a valid expression"); }
      if (!ok) fail(`must match ${s.pattern}`);
    }
  }
  if (typeof value === "number") {
    if (s.minimum !== undefined && value < s.minimum) fail(`must be at least ${s.minimum}`);
    if (s.maximum !== undefined && value > s.maximum) fail(`must be at most ${s.maximum}`);
    if (typeof s.exclusiveMinimum === "number" && value <= s.exclusiveMinimum) fail(`must be more than ${s.exclusiveMinimum}`);
    if (typeof s.exclusiveMaximum === "number" && value >= s.exclusiveMaximum) fail(`must be less than ${s.exclusiveMaximum}`);
  }
  if (Array.isArray(value)) {
    if (s.minItems !== undefined && value.length < s.minItems) fail(`must have at least ${s.minItems} items`);
    if (s.maxItems !== undefined && value.length > s.maxItems) fail(`must have at most ${s.maxItems} items`);
    if (s.uniqueItems && new Set(value.map(v => digestOf(v))).size !== value.length) fail("items must be unique");
    if (s.items !== undefined) value.forEach((v, i) => checkSchema(s.items, v, `${path}[${i}]`, errors, depth + 1));
  }
  if (kind === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of s.required ?? []) if (!Object.hasOwn(obj, key)) fail(`${key} is required`);
    const props = (s.properties ?? {}) as Record<string, unknown>;
    for (const [key, v] of Object.entries(obj)) {
      if (Object.hasOwn(props, key)) checkSchema(props[key], v, `${path}.${key}`, errors, depth + 1);
      else if (s.additionalProperties === false) fail(`${key} is not allowed`);
      else if (s.additionalProperties && typeof s.additionalProperties === "object") checkSchema(s.additionalProperties, v, `${path}.${key}`, errors, depth + 1);
    }
  }
  for (const sub of s.allOf ?? []) checkSchema(sub, value, path, errors, depth + 1);
  if (s.anyOf && !s.anyOf.some((sub: unknown) => !checkSchema(sub, value, path, [], depth + 1).length)) fail("matches none of the allowed shapes");
  if (s.oneOf && s.oneOf.filter((sub: unknown) => !checkSchema(sub, value, path, [], depth + 1).length).length !== 1) fail("must match exactly one allowed shape");
  return errors;
}

// ───────── the dispatch hook's target ─────────

export interface HandledCall {
  binding: ToolBinding;
  manifest: ToolManifest;
  def: ToolDefinition;
  args: unknown;
  record: ToolInvocation;
  /** the broker's approved-contract lookup (it refuses anything outside the attempt's approved scope) */
  contract(id?: string): { contract: string; schemas: { name: string; schema: unknown }[] };
  /** the broker's per-call authorization, checked again before a connection's result is returned */
  authorize(): void;
}

/** The same two shapes the broker's own reads return. */
type CallResult = { content: { type: string; text: string }[]; structuredContent: Record<string, unknown>; isError?: undefined }
  | { isError: true; content: { type: string; text: string }[]; structuredContent?: undefined };
const ok = (result: Record<string, unknown>): CallResult => ({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });

/** Handles one granted call the broker sent here. Refusals of its own are recorded on `record`; anything else is the broker's. */
export function handleCall(call: HandledCall): CallResult {
  const { binding, def, args, record } = call;
  const known = [...binding.knownSecrets?.() ?? []].flatMap(value => [value, JSON.stringify(value).slice(1, -1)]);
  try {
    if (!args || typeof args !== "object" || Array.isArray(args) || record.inputBytes > MAX_INPUT) throw new Refused("invalid tool arguments");
    const invalid = checkSchema(def.inputSchema, args);
    if (invalid.length) throw new Refused(`invalid tool arguments: ${invalid[0].path} ${invalid[0].message}`);
    const input = args as Record<string, unknown>;
    let result: Record<string, unknown>;
    if (def.id === "contract.validate") result = validateContract(call, input);
    else if (CONNECTION_TOOLS.includes(def.id)) result = connectionRead(call, input, known);
    else result = request(call, input, known);
    const encoded = JSON.stringify(result);
    record.outputBytes = Buffer.byteLength(encoded);
    if (record.outputBytes > (CONNECTION_TOOLS.includes(def.id) ? MAX_CI_OUTPUT : MAX_CI_OUTPUT * 2)) throw new Refused("tool result exceeds size limit");
    if (redact(encoded, known, Number.MAX_SAFE_INTEGER) !== encoded) throw new Refused("tool result contains restricted content");
    record.outcome = "succeeded";
    return ok(result);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    record.outcome = e.outcome;
    record.reason = e.message;
    record.outputBytes = 0;
    return { isError: true, content: [{ type: "text", text: e.message }] };
  }
}

// ───────── contract.validate: pure, against an approved schema ─────────

function validateContract(call: HandledCall, input: Record<string, unknown>) {
  const { contract, schemas } = call.contract(input.contract as string | undefined);
  const unchecked = new Set(schemas.flatMap(s => [...uncheckedKeywords(s.schema)]));
  if (unchecked.size) throw new Refused(`the approved schema uses keywords Studio cannot check: ${[...unchecked].sort().slice(0, 5).join(", ")}`);
  const results = schemas.map(s => checkSchema(s.schema, input.value));
  const passed = results.some(r => !r.length);
  return { contract, valid: passed, errors: passed ? [] : results[0].slice(0, MAX_ERRORS).map(e => ({ path: e.path.slice(0, 200), message: e.message.slice(0, 300) })) };
}

// ───────── request tools ─────────

const view = (r: ToolRequestRecord) => ({ id: r.id, kind: r.kind, journal: r.journal, ...(r.outcome && { outcome: r.outcome }), ...(r.reason && { reason: r.reason }),
  summary: r.summary, at: r.at, link: r.link, ...(r.expansion && { expansion: r.expansion }), ...(r.decision && { decision: r.decision }),
  ...(r.feedback && { feedback: r.feedback }) });

export const requestId = (executionId: string, tool: string, key: string) => "TR-" + digestOf([executionId, tool, key]).slice(7, 27).toUpperCase();

function request(call: HandledCall, input: Record<string, unknown>, known: string[]) {
  const { binding, def, record } = call;
  const services = binding.requests;
  const kind = REQUESTS[def.id as StudioRequestToolId];
  const key = String(input.idempotencyKey);
  if (redact(key, known, 64) !== key) throw new Refused("the idempotency key looks like a credential; use your own short token");
  if (!services) throw new Refused("request tools are not available on this channel");
  record.idempotencyKey = key;
  const { execution: ex, plan } = binding;
  const id = requestId(ex.executionId, def.id, key);
  const store = services.store;
  const existing = store.state.toolRequests?.[id];
  if (existing) {
    // the same attempt, tool and key: return the first request's outcome, settling it first if it was left unknown
    if (existing.journal === "journaled") reconcile(store, existing, services);
    const result: ToolRequestResult = { requestId: id, kind, outcome: "duplicate", ...(existing.outcome && { firstOutcome: existing.outcome }),
      ...(existing.reason && { reason: existing.reason }) };
    record.request = result;
    return { ...result, record: view(existing) };
  }
  const text = (v: unknown, max: number) => redact(String(v ?? ""), known, max);
  const at = nowIso();
  const journaled: ToolRequestRecord = { id, kind, tool: def.id as StudioRequestToolId, executionId: ex.executionId, idempotencyKey: key,
    initiativeId: plan.initiativeId, planId: plan.id, workPackageId: ex.workPackageId, journal: "journaled", at,
    link: `#/work/${plan.initiativeId}/run?${new URLSearchParams({ pkg: ex.workPackageId, ex: ex.executionId })}`,
    summary: text(kind === "decision" ? input.title : kind === "feedback" ? input.message : kind === "expansion" ? input.reason : input.summary, 300),
    ...(input.detail || input.rationale ? { detail: text(input.detail ?? input.rationale, 2000) } : {}),
    ...(kind === "expansion" && { expansion: { capability: text(input.capability, 80) } }),
    ...(kind === "decision" && { decision: { choice: text(input.choice, 500), alternatives: ((input.alternatives as string[] | undefined) ?? []).map(a => text(a, 200)), status: "proposed" as const } }),
    ...(kind === "feedback" && { feedback: { category: input.category as NonNullable<ToolRequestRecord["feedback"]>["category"] } }) };
  // journal first: a crash from here on leaves a record that a repeated call or a restart reconciles, never a second request
  const saved = store.mutate(s => (s.toolRequests ??= {})[id] = journaled);
  let outcome: ToolRequestResult["outcome"] = "accepted";
  let reason: string | undefined;
  if (kind === "expansion") {
    const answer = services.expand(saved);
    outcome = answer.outcome;
    reason = answer.reason;
    if (answer.resolution) store.mutate(() => { saved.expansion!.resolution = answer.resolution; });
  }
  store.mutate(() => {
    // an expansion the policy already settled while this call was in flight keeps its settled outcome
    if (!saved.outcome || saved.outcome === "pending") { saved.outcome = outcome as NonNullable<ToolRequestRecord["outcome"]>; if (reason) saved.reason = text(reason, 500); }
    saved.journal = "handled";
    saved.updatedAt = nowIso();
  });
  const result: ToolRequestResult = { requestId: id, kind, outcome: saved.outcome!, ...(saved.reason && { reason: saved.reason }) };
  record.request = result;
  return { ...result, record: view(saved) };
}

/**
 * Settles a request whose outcome was never recorded (the controller stopped between the journal and the outcome). It reads
 * what Studio holds and never sends the request again: an expansion counts as applied only if an environment revision names it.
 */
/** review fix: an expansion handed to the environment policy, whose result never came back (Studio stopped while it ran). */
const unfinishedExpansion = (r: ToolRequestRecord) => r.kind === "expansion" && r.journal === "handled" && r.outcome === "pending" && !r.expansion?.resolution;

export function reconcile(store: OperationalStore, r: ToolRequestRecord, services?: Pick<ToolRequestServices, "inFlight">) {
  if (r.journal !== "journaled" && !unfinishedExpansion(r)) return r;
  if (r.kind === "expansion" && services?.inFlight?.(r.id)) return r;
  store.mutate(s => {
    if (r.kind !== "expansion") {
      // the record is the whole request: nothing else was to be done
      r.outcome = "accepted";
    } else {
      const revision = Object.values(s.environments).flatMap(env => env.revisions.map(rev => ({ env, rev }))).find(x => x.rev.reason.includes(r.id));
      if (revision) {
        r.outcome = "accepted";
        r.expansion = { ...r.expansion!, resolution: "applied", environmentRevision: revision.rev.revision };
      } else {
        r.outcome = "refused";
        r.reason = "Studio could not confirm that this request was handled, so it was not sent again. Send a new request with a new key if you still need it.";
      }
    }
    r.journal = "reconciled";
    r.updatedAt = nowIso();
  });
  return r;
}

/** On controller restart: every request left journaled is settled (no expansion is in flight after a restart). */
export function reconcileToolRequests(store: OperationalStore): string[] {
  return Object.values(store.state.toolRequests ?? {}).filter(r => r.journal === "journaled" || unfinishedExpansion(r)).map(r => {
    reconcile(store, r);
    return `${r.id} (${r.tool} for ${r.executionId}) → ${r.outcome}`;
  });
}

// ───────── a connection-backed read ─────────

/** The project's approved connection for a tool: in the project's workspace, backing that tool. Active ones first. */
export function connectionFor(state: OperationalState, initiativeId: string, toolId: ToolDefinition["id"], repositoryIds: string[] = []): ToolConnection | undefined {
  const projectId = state.initiatives[initiativeId]?.projectId ?? DEFAULT_PROJECT_ID;
  const project = state.projects[projectId];
  const candidates = (project?.toolConnectionIds ?? []).map(id => state.toolConnections?.[id])
    .filter((c): c is ToolConnection => !!c && c.studioWorkspaceId === project!.studioWorkspaceId && c.tools.some(t => t.id === toolId));
  // review fix: with several connections, prefer one that may read the step's own repositories
  const covers = (c: ToolConnection) => c.resourceIds.some(id => repositoryIds.includes(state.repositoryBindings[id]?.repositoryId));
  return candidates.find(c => c.state === "active" && covers(c)) ?? candidates.find(c => c.state === "active")
    ?? candidates.find(c => c.state === "suspended" && covers(c)) ?? candidates.find(c => c.state === "suspended") ?? candidates[0];
}
/** The Studio repositories a step works in. */
const stepRepositories = (plan: ExecutionPlan, workPackageId: string) =>
  (plan.packages.find(w => w.metadata.id === workPackageId)?.spec.repositories ?? []).map(r => r.id);

/** Required connection-backed tools whose project has no active approved connection: the step blocks before its first turn. */
export function connectionBlockers(state: OperationalState, plan: ExecutionPlan, manifest: ToolManifest): string[] {
  const grants = plan.packages.find(w => w.metadata.id === manifest.workPackageId)?.spec.toolGrants ?? [];
  return manifest.tools.filter(t => CONNECTION_TOOLS.includes(t.id) && grants.some(g => g.id === t.id && g.required !== false))
    .flatMap(t => connectionFor(state, plan.initiativeId, t.id, stepRepositories(plan, manifest.workPackageId))?.state === "active" ? []
      : [`Required Studio tool ${t.id} needs a connection approved for this workspace and chosen by the project (Settings → Connections)`]);
}

function connectionRead(call: HandledCall, input: Record<string, unknown>, known: string[]) {
  const { binding, def, record } = call;
  const services = binding.requests;
  if (!services) throw new Refused("connection-backed tools are not available on this channel");
  const state = services.store.state;
  const connection = connectionFor(state, binding.plan.initiativeId, def.id, stepRepositories(binding.plan, binding.execution.workPackageId));
  if (!connection) throw new Refused(`this project has no approved connection for ${def.id}`);
  record.connectionId = connection.id;
  if (connection.state === "revoked") throw new Refused("the connection was revoked");
  if (connection.state === "suspended") throw new Refused("consent revoked: the connection is suspended until an admin refreshes it");
  if (connection.tools.find(t => t.id === def.id)!.schemaDigest !== def.schemaDigest) {
    throw new Refused(`schema drift: the connection was approved for another version of ${def.id}; an admin must approve it again`);
  }
  const connector = services.connectors?.[connection.provider] ?? GITHUB_CI;
  let read: ConnectorRead;
  try { read = connector.read({ state, connection, executionId: binding.execution.executionId, selector: input as CiSelector, known }); }
  catch { throw new Refused("the connection is unavailable right now; try again later", "failed"); }
  if (!read.ok) throw new Refused(read.reason);
  const drift = checkSchema(def.outputSchema, read.result);
  if (drift.length) throw new Refused(`schema drift: the connection returned a result Studio did not approve (${drift[0].path} ${drift[0].message})`);
  call.authorize();
  return read.result;
}
