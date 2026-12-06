import type { ExecutionPlan, HarnessIntegrationId, RuntimeKind, ToolDefinition, ToolManifest, WorkPackage } from "../contracts/index.ts";
import { digestOf } from "../common/canonical.ts";
import { approvedPlanDigest } from "../planning-engine/supervisor.ts";
import { isContractGate, requiredContracts } from "../dependency-scheduler/contracts.ts";

function immutable<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(immutable);
    Object.freeze(value);
  }
  return value;
}

const text = { type: "string" };
const texts = { type: "array", items: text };
const objectSchema = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object", properties, required, additionalProperties: false });

export const packageSchema = objectSchema({
  packageId: text, revision: { type: "integer" }, title: text, objective: text, type: text, output: text,
  scope: objectSchema({ writable: texts, protected: texts }, ["writable", "protected"]),
  acceptance: texts, dependencies: texts,
}, ["packageId", "revision", "title", "objective", "type", "output", "scope", "acceptance", "dependencies"]);

export const findingsSchema = immutable(objectSchema({
  reviewedPaths: { type: "array", minItems: 1, uniqueItems: true, items: text },
  findings: { type: "array", items: objectSchema({ path: text, line: { type: "integer", minimum: 1 },
    severity: { enum: ["critical", "high", "medium", "low"] }, summary: text, evidence: text },
  ["path", "line", "severity", "summary", "evidence"]) },
}, ["reviewedPaths", "findings"]));

function definition(id: ToolDefinition["id"], description: string, selector: string, outputSchema: Record<string, unknown>): ToolDefinition {
  const inputSchema = objectSchema({ [selector]: { type: "string", minLength: 1, maxLength: 256 } });
  return immutable({ id, mcpName: id, version: 1, description, effect: "read", inputSchema, outputSchema,
    schemaDigest: digestOf({ inputSchema, outputSchema }) });
}

// wave3-B2: request tools, a pure contract check and one connection-backed read. Inputs are bounded by their schemas.
const bounded = (maxLength: number, minLength = 1) => ({ type: "string", minLength, maxLength });
const idempotencyKey = { type: "string", pattern: "^[A-Za-z0-9._:-]{1,64}$", minLength: 1, maxLength: 64,
  description: "Your own key for this request. Send the same key again to get the first outcome instead of a second request." };
const requestOutput = objectSchema({ requestId: text, kind: { enum: ["blocker", "expansion", "decision", "feedback"] },
  outcome: { enum: ["accepted", "pending", "refused", "duplicate"] }, firstOutcome: { enum: ["accepted", "pending", "refused"] }, reason: text,
  record: { type: "object" } }, ["requestId", "kind", "outcome", "record"]);
const checkState = { enum: ["queued", "running", "waiting", "passed", "failed", "cancelled", "skipped", "neutral", "timed-out", "action-required", "stale"] };
export const ciResultsSchema = immutable(objectSchema({
  repository: text, pullRequest: { type: "integer", minimum: 1 }, headSha: text,
  state: { enum: ["none", "pending", "passing", "failing", "needs-action"] },
  total: { type: "integer", minimum: 0 }, failing: texts, waitingOn: texts,
  checks: { type: "array", items: objectSchema({ name: text, producer: text, state: checkState, url: text, excerpt: text }, ["name", "state"]) },
  reviews: objectSchema({ approved: { type: "integer", minimum: 0 }, changesRequested: { type: "integer", minimum: 0 } }, ["approved", "changesRequested"]),
  connection: objectSchema({ id: text, origin: text }, ["id", "origin"]),
}, ["repository", "pullRequest", "headSha", "state", "total", "failing", "waitingOn", "checks", "reviews", "connection"]));

function tool(id: ToolDefinition["id"], effect: ToolDefinition["effect"], description: string, inputSchema: Record<string, unknown>,
    outputSchema: Record<string, unknown>): ToolDefinition {
  return immutable({ id, mcpName: id, version: 1, description, effect, inputSchema, outputSchema, schemaDigest: digestOf({ inputSchema, outputSchema }) });
}

export const TOOL_REGISTRY = immutable({
  "package.get_spec": definition("package.get_spec", "Read the approved task specification for this package or a direct dependency. Defaults to the current package.", "packageId", packageSchema),
  "contract.get_schema": definition("contract.get_schema", "Read a contract approved for this package. Omit contract for the current package's default schema.", "contract",
    objectSchema({ contract: text, schemas: { type: "array", items: objectSchema({ name: text, schema: { type: "object" } }, ["name", "schema"]) } }, ["contract", "schemas"])),
  // wave3-B2
  "package.report_blocker": tool("package.report_blocker", "request", "Tell the people on this task that something blocks this step. Studio records it and shows it to them; it grants nothing.",
    objectSchema({ summary: bounded(300), detail: bounded(2000, 0), idempotencyKey }, ["summary", "idempotencyKey"]), requestOutput),
  "environment.request_expansion": tool("environment.request_expansion", "request", "Ask for a capability this step's environment lacks, such as runtime.python. Studio applies its environment policy: a change it can make live gives the environment its next revision; anything else needs a new plan.",
    objectSchema({ capability: { type: "string", pattern: "^[a-z][a-z0-9.-]{0,79}$" }, reason: bounded(300), idempotencyKey }, ["capability", "reason", "idempotencyKey"]), requestOutput),
  "decision.record": tool("decision.record", "request", "Record a decision you made or propose, for a person to review. It is a proposal, never an approval.",
    objectSchema({ title: bounded(200), choice: bounded(500), rationale: bounded(2000, 0), alternatives: { type: "array", maxItems: 5, items: bounded(200) }, idempotencyKey },
      ["title", "choice", "idempotencyKey"]), requestOutput),
  "feedback.submit": tool("feedback.submit", "request", "Send feedback about the brief, the tools or the environment of this step.",
    objectSchema({ category: { enum: ["brief", "tools", "environment", "other"] }, message: bounded(2000), idempotencyKey }, ["category", "message", "idempotencyKey"]), requestOutput),
  "contract.validate": tool("contract.validate", "read", "Check a value against a contract approved for this package, without changing anything. Omit contract for the current package's default schema.",
    objectSchema({ contract: { type: "string", minLength: 1, maxLength: 256 }, value: {} }, ["value"]),
    objectSchema({ contract: text, valid: { type: "boolean" }, errors: { type: "array", maxItems: 20, items: objectSchema({ path: text, message: text }, ["path", "message"]) } },
      ["contract", "valid", "errors"])),
  "ci.get_results": tool("ci.get_results", "read", "Read the CI results GitHub reported for this step's own pull request at its current head, through the project's approved GitHub connection.",
    objectSchema({ repository: { type: "string", minLength: 1, maxLength: 200 }, pullRequest: { type: "integer", minimum: 1 }, headSha: { type: "string", pattern: "^[0-9a-f]{40}$" } }),
    ciResultsSchema),
});

export function toolGrant(id: keyof typeof TOOL_REGISTRY) {
  const { version, schemaDigest } = TOOL_REGISTRY[id];
  return { id, version, schemaDigest, required: true };
}

// Admission also requires a live transport for non-native placements.
const placements: readonly RuntimeKind[] = Object.freeze(["native", "docker", "remote"]);
export const STUDIO_TOOL_ATTACHMENTS: Readonly<Partial<Record<HarnessIntegrationId, readonly RuntimeKind[]>>> = Object.freeze({
  "fixture.cli": placements, "fixture.acp": placements, "claude.cli": placements, "claude.acp": placements,
  "codex.app-server": placements, "codex.exec": placements,
  "opencode.cli": placements, "opencode.acp": placements,
});

/** Only explicitly granted operations on the immutable approved plan can enter a manifest. */
export function compileToolManifest(plan: ExecutionPlan, wpId: string, executionId: string, integrationId: HarnessIntegrationId | null,
    runtime: RuntimeKind | null, relay?: "docker" | "runner" | "upgrade"): ToolManifest {
  const wp = plan.packages.find(w => w.metadata.id === wpId);
  if (!wp) throw new Error("unknown work package for tool manifest");
  const grants = wp.spec.toolGrants ?? [];
  const tools: ToolDefinition[] = [];
  const blockedReasons: string[] = [];
  if (grants.length && (!plan.approved || !plan.approvedDigest || approvedPlanDigest(plan) !== plan.approvedDigest)) {
    blockedReasons.push("Studio tool grants require a matching approved plan digest");
  } else {
    for (const grant of grants) {
      const def = Object.hasOwn(TOOL_REGISTRY, grant.id) ? TOOL_REGISTRY[grant.id as ToolDefinition["id"]] : undefined;
      let reason: string | undefined;
      // each reason names its tool, so preflight and the Run view can say which one (wave 2 merge)
      if (!def) reason = `Required Studio tool ${String(grant.id).slice(0, 80)} is missing from the registry`;
      else if (grant.version !== def.version || grant.schemaDigest !== undefined && grant.schemaDigest !== def.schemaDigest) {
        reason = `Studio tool version or schema mismatch for ${def.id}`;
      } else if (runtime === "remote" && relay === "upgrade") reason = `Required Studio tool ${def.id} has no relay on the remote runtime; upgrade the runner to use Studio tools`;
      else if (!runtime || runtime === "docker" && relay !== "docker" || runtime === "remote" && relay !== "runner") reason = `Required Studio tool ${def.id} has no relay on the ${runtime ?? "chosen"} runtime`;
      else if (!integrationId || !STUDIO_TOOL_ATTACHMENTS[integrationId]?.includes(runtime)) reason = `Required Studio tool ${def.id} cannot attach to ${integrationId ?? "this integration"}`;
      if (reason) {
        if (grant.required !== false && !blockedReasons.includes(reason)) blockedReasons.push(reason);
      } else if (def && !tools.includes(def)) tools.push(def);
    }
  }
  const packageIds = [...new Set([wpId, ...wp.spec.dependencies.map(edge => edge.package)])].sort();
  const contractIds = new Set(wp.spec.dependencies.filter(isContractGate).flatMap(edge => requiredContracts(plan, edge)));
  const contracts = [...contractIds].sort().flatMap(id => {
    const approval = plan.contractApprovals?.[id];
    return approval && plan.solutionDesign.contracts.includes(id) ? [{ id, digest: approval.digest, artifactRef: approval.artifactRef }] : [];
  });
  const resolved = { v: 1 as const, executionId, planId: plan.id, ...(plan.approvedDigest && { approvedDigest: plan.approvedDigest }),
    workPackageId: wpId, integrationId, runtime, tools: tools.sort((a, b) => a.id.localeCompare(b.id)), packageIds, contracts, blockedReasons };
  return immutable({ ...resolved, digest: digestOf(resolved) });
}

export function publicPackage(wp: WorkPackage) {
  return { packageId: wp.metadata.id, revision: wp.metadata.revision, title: wp.spec.title, objective: wp.spec.objective,
    type: wp.spec.type, output: wp.spec.output ?? "change", scope: wp.spec.scope, acceptance: wp.spec.acceptance,
    dependencies: wp.spec.dependencies.map(d => d.package) };
}
