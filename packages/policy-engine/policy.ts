import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import YAML from "yaml";
import { ROOT } from "../common/fsutil.ts";
import { digestOf } from "../common/canonical.ts";
import type { DependencyGraph, PolicyDecision, ComponentLifecycle, RuntimeKind } from "../contracts/index.ts";
import type { ComponentRegistry } from "../environment-factory/component-registry.ts";

export interface Policy {
  id: string; revision: string;
  allowLifecycles: ComponentLifecycle[];
  denyPrivileged: boolean;
  inferredRequiresApproval: boolean;
  requireApprovalCategories: string[];
  deniedCapabilities: string[];
  allowedNetworkProfiles: string[];
  defaultNetwork: string;
  trustedLocalNative: boolean;
  isolation: Record<string, RuntimeKind[]>;
  access: Record<string, Record<string, string>>;
}

export function loadPolicy(id = "default"): Policy {
  return YAML.parse(readFileSync(resolve(ROOT, "registries/policies", `${id}.yaml`), "utf8"));
}

/** Policy engine (§3.1: owns authorization decisions; §11.2 policyEngine.evaluate(graph)). */
export function evaluatePolicy(graph: DependencyGraph, policy: Policy, registry: ComponentRegistry, ctx: { approvals?: string[]; restricted?: boolean } = {}): PolicyDecision {
  const approvals = new Set(ctx.approvals ?? []);
  const decisions: PolicyDecision["decisions"] = [];
  for (const n of graph.nodes) {
    const c = registry.get(n.componentId)!;
    if (!policy.allowLifecycles.includes(c.metadata.lifecycle)) decisions.push({ rule: "component.lifecycle", effect: approvals.has(n.componentId) ? "allow" : "deny", subject: n.componentId, reason: `lifecycle '${c.metadata.lifecycle}' is not permitted for execution` });
    if (c.spec.security.privileged && policy.denyPrivileged) decisions.push({ rule: "security.privileged", effect: "deny", subject: n.componentId, reason: "privileged components (e.g. Docker-in-Docker) are prohibited by default (§32.2)" });
    if (policy.requireApprovalCategories.includes(c.metadata.category)) decisions.push({ rule: "category.approval", effect: approvals.has(n.componentId) ? "allow" : "require-approval", subject: n.componentId, reason: `${c.metadata.category} allocation requires explicit approval` });
    if (!policy.allowedNetworkProfiles.includes(c.spec.security.networkProfile)) decisions.push({ rule: "network.profile", effect: "deny", subject: n.componentId, reason: `network profile ${c.spec.security.networkProfile} not allowed` });
    for (const p of n.provides) if (policy.deniedCapabilities.includes(p)) decisions.push({ rule: "capability.denied", effect: "deny", subject: n.componentId, reason: `capability ${p} denied by policy` });
  }
  for (const p of graph.pendingApprovals) decisions.push({ rule: "inferred.requires-approval", effect: "require-approval", subject: p.capability, reason: `inferred from ${p.source?.path ?? p.source?.ref}; not installed until approved (§9.2)` });
  for (const c of graph.conflicts) decisions.push({ rule: `resolution.${c.kind}`, effect: "deny", subject: c.capability, reason: c.detail });
  if (!decisions.some((d) => d.effect !== "allow")) decisions.push({ rule: "default", effect: "allow", subject: "environment", reason: "all components satisfy policy" });
  // pending inferred approvals do not block: the requirement is simply not installed (reported for review)
  const blocking = decisions.filter((d) => d.effect === "deny" || (d.effect === "require-approval" && d.rule !== "inferred.requires-approval"));
  const body = { policyId: policy.id, policyRevision: policy.revision, decisions };
  return { id: `POL-${digestOf(body).slice(7, 19)}`, allowed: blocking.length === 0, ...body, digest: digestOf(body) };
}
