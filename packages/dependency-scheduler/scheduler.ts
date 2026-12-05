import { isContractGate, requiredContracts } from "./contracts.ts";
import type { ExecutionPlan, WorkPackage, WorkPackageState, ScopeConflict } from "../contracts/index.ts";
import { globsOverlap } from "../common/glob.ts";
import { scopeIn } from "../common/scope.ts";

const DONE_FOR: Record<string, WorkPackageState[]> = {
  integrated: ["Integrated", "Delivered"],
  delivered: ["Delivered"],
  verified: ["IntegrationQueued", "Integrated", "Delivered"],
  completed: ["IntegrationQueued", "Integrated", "Delivered"],
};
const ACTIVE: WorkPackageState[] = ["Provisioning", "Running", "Verifying"];

/** Conflict-aware scope analysis (§34): path overlap, protected-path intrusion and shared manifests. */
export function detectScopeConflicts(packages: WorkPackage[]): ScopeConflict[] {
  const out: ScopeConflict[] = [];
  const manifests = /(^|\/)(package\.json|pom\.xml|build\.gradle|pnpm-lock\.yaml|go\.mod|Cargo\.toml)$/;
  for (let i = 0; i < packages.length; i++) for (let j = i + 1; j < packages.length; j++) {
    const a = packages[i], b = packages[j];
    // scopes only collide inside a repository both steps change; a step over several repositories is compared repository by repository
    const shared = a.spec.repositories.filter(r => b.spec.repositories.some(other => other.id === r.id)).map(r => r.id);
    if (a.spec.repositories.length && b.spec.repositories.length && !shared.length) continue;
    for (const repositoryId of shared.length ? shared : [undefined]) {
      const sa = repositoryId ? scopeIn(a, repositoryId) : a.spec.scope, sb = repositoryId ? scopeIn(b, repositoryId) : b.spec.scope;
      for (const ga of sa.writable) for (const gb of sb.writable) {
        if (globsOverlap(ga, gb)) out.push({ a: a.metadata.id, b: b.metadata.id, kind: manifests.test(ga) || manifests.test(gb) ? "manifest" : "path", detail: `${ga} ∩ ${gb}` });
      }
      for (const [x, y, sx, sy] of [[a, b, sa, sb], [b, a, sb, sa]] as const) for (const gw of sx.writable) for (const gp of sy.protected) {
        if (globsOverlap(gw, gp)) out.push({ a: x.metadata.id, b: y.metadata.id, kind: "protected", detail: `${x.metadata.id} writes ${gw} which ${y.metadata.id} treats as protected (${gp})` });
      }
    }
  }
  return out;
}

export interface Readiness { packageId: string; ready: boolean; reasons: string[]; blockedBy: string[] }

/**
 * Dependency graph scheduler (§6.2, ORC-04/05). A package is dispatchable only when every dependency
 * condition holds and no conflicting package is currently active (exclusive scope lock).
 */
export function evaluateReadiness(plan: ExecutionPlan, states: Record<string, WorkPackageState>): Readiness[] {
  const conflicts = plan.conflicts.length ? plan.conflicts : detectScopeConflicts(plan.packages);
  return plan.packages.map((wp) => {
    const id = wp.metadata.id; const reasons: string[] = []; const blockedBy: string[] = [];
    const st = states[id] ?? "Planned";
    if (!["Planned", "Ready", "Interrupted", "RepairRequired", "Failed", "Blocked"].includes(st)) reasons.push(`state ${st}`);
    if (!plan.approved) reasons.push("plan revision not approved");
    for (const d of wp.spec.dependencies) {
      const depState = states[d.package] ?? "Planned";
      if (isContractGate(d)) {
        const contracts = requiredContracts(plan, d);
        if (!contracts.length || !contracts.every(contract => plan.contractApprovals?.[contract]?.digest)) {
          reasons.push(`${d.package}: contract approval pending`);
          blockedBy.push(d.package);
        }
        continue;
      }
      const ok = (DONE_FOR[d.condition] ?? []).includes(depState);
      if (!ok) { reasons.push(`${d.package} must be ${d.condition} (is ${depState})`); blockedBy.push(d.package); }
    }
    for (const c of conflicts) {
      const other = c.a === id ? c.b : c.b === id ? c.a : null;
      if (other && ACTIVE.includes(states[other] ?? "Planned")) { reasons.push(`exclusive scope lock held by ${other} (${c.kind}: ${c.detail})`); blockedBy.push(other); }
    }
    return { packageId: id, ready: reasons.length === 0, reasons, blockedBy: [...new Set(blockedBy)] };
  });
}

/** Topological layering for the planning canvas; throws on dependency cycles. */
export function layerPlan(packages: WorkPackage[]): string[][] {
  const deps = new Map(packages.map((p) => [p.metadata.id, p.spec.dependencies.map((d) => d.package).filter((d) => packages.some((x) => x.metadata.id === d))]));
  const layers: string[][] = []; const placed = new Set<string>();
  while (placed.size < packages.length) {
    const layer = [...deps].filter(([id, ds]) => !placed.has(id) && ds.every((d) => placed.has(d))).map(([id]) => id).sort();
    if (!layer.length) throw new Error("work package dependency cycle detected");
    layer.forEach((l) => placed.add(l)); layers.push(layer);
  }
  return layers;
}
