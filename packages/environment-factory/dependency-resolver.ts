import type { Requirement, DependencyGraph, ResolvedNode, ResolutionConflict, Platform, EnvironmentComponent } from "../contracts/index.ts";
import { platformKey } from "../contracts/index.ts";
import { maxSatisfying, compare, satisfies } from "../common/semver.ts";
import { canonicalize } from "../common/canonical.ts";
import type { ComponentRegistry } from "./component-registry.ts";

const LAYER: Record<string, number> = { os: 0, library: 1, security: 1, build: 2, runtime: 2, service: 3, harness: 5, capability: 6, utility: 6, testing: 6, hardware: 1, external: 7 };

export interface ResolveOptions { platform?: Platform; approvals?: string[]; preferredProviders?: Record<string, string> }

/** Platform selection from requirement conditions (Swift → darwin, .NET Framework → windows). */
export function selectPlatform(reqs: Requirement[], override?: Platform): Platform {
  if (override) return override;
  const os = reqs.flatMap((r) => r.conditions ?? []).map((c) => c.os).find((o) => o === "darwin" || o === "windows");
  if (os === "darwin") return { os: "darwin", architecture: "arm64" };
  if (os === "windows") return { os: "windows", architecture: "amd64" };
  return { os: "linux", architecture: "amd64" };
}

/**
 * Transitive dependency resolver (§11). Supports version ranges, exact versions, alternative providers,
 * conditional (platform) dependencies, incompatibilities, optional dependencies, aliases, transitive
 * closure and cycle detection. Deterministic: identical normalized inputs + registry revision ⇒ identical graph.
 */
export function resolveDependencies(input: Requirement[], registry: ComponentRegistry, opts: ResolveOptions = {}): DependencyGraph {
  const reqs = [...input].map((r) => ({ ...r, capability: registry.alias(r.capability) })).sort((a, b) => canonicalize(a).localeCompare(canonicalize(b)));
  const platform = selectPlatform(reqs, opts.platform);
  const pk = platformKey(platform);
  const approvals = new Set(opts.approvals ?? []);
  const conflicts: ResolutionConflict[] = [];
  const warnings: string[] = [];
  const pendingApprovals: Requirement[] = [];

  type Sel = { component: EnvironmentComponent; reasons: ResolvedNode["reasons"]; constraints: { c?: string; source: Requirement["source"] }[]; optional: boolean };
  const selected = new Map<string, Sel>();
  const capProvider = new Map<string, string>();
  const queue: Requirement[] = [{ capability: "platform.base", classification: "approved", source: { kind: "policy", ref: `platform:${pk}` } }, ...reqs];
  const nonInferred = new Set(reqs.filter((r) => r.classification !== "inferred").map((r) => r.capability));

  while (queue.length) {
    const r = queue.shift()!;
    const cap = r.capability;
    if (r.conditions?.length && !r.conditions.some((c) => (!c.os || c.os === platform.os) && (!c.architecture || c.architecture === platform.architecture))) {
      if (!r.optional && r.source?.kind === "repository" && (r.classification !== "inferred" || approvals.has(cap))) {
        const required = r.conditions.map(c => [c.os ?? "*", c.architecture ?? "*"].join("/")).join(" or ");
        conflicts.push({ capability: cap, kind: "platform", detail: cap + " requires " + required + ", selected " + pk,
          constraints: [{ constraint: required, source: r.source }], resolutionOptions: ["Select a compatible runner"] });
      }
      continue;
    }
    if (r.classification === "inferred" && !approvals.has(cap) && !nonInferred.has(cap) && !capProvider.has(cap)) {
      if (!pendingApprovals.some((p) => p.capability === cap)) pendingApprovals.push(r);
      continue;
    }
    let providerId = capProvider.get(cap);
    if (!providerId) {
      const already = [...selected.values()].find((s) => s.component.spec.provides.includes(cap));
      if (already) providerId = already.component.metadata.id;
    }
    if (!providerId) {
      const all = registry.providersOf(cap);
      const onPlatform = registry.providersOf(cap, platform);
      const preferred = opts.preferredProviders?.[cap];
      const chosen = (preferred && onPlatform.find((c) => c.metadata.id === preferred)) || onPlatform[0];
      if (!chosen) {
        if (r.optional) { warnings.push(`optional capability ${cap} has no provider on ${pk}; skipped`); continue; }
        conflicts.push({
          capability: cap,
          kind: all.length ? "platform" : "unprovided",
          detail: all.length ? `${cap} is only available on ${[...new Set(all.flatMap((c) => c.spec.platforms))].join(", ")} (environment platform: ${pk})` : `no registered component provides ${cap}`,
          constraints: [{ constraint: r.versionConstraint, source: r.source }],
          resolutionOptions: all.length ? ["Rebind to a compatible runner platform", "Split into a separate environment"] : ["Propose a new component (requires certification)", "Remove the requirement", "Bind an approved external service"],
        });
        continue;
      }
      providerId = chosen.metadata.id;
      if (onPlatform.length > 1) warnings.push(`${cap}: selected ${providerId} over alternatives ${onPlatform.slice(1).map((c) => c.metadata.id).join(", ")}`);
    }
    capProvider.set(cap, providerId);
    const comp = registry.get(providerId)!;
    let sel = selected.get(providerId);
    const isNew = !sel;
    if (!sel) { sel = { component: comp, reasons: [], constraints: [], optional: !!r.optional }; selected.set(providerId, sel); }
    if (!r.optional) sel.optional = false;
    sel.reasons.push({ capability: cap, constraint: r.versionConstraint, source: r.source, classification: r.classification });
    const primary = cap === comp.metadata.id || cap === comp.spec.provides[0];
    if (r.versionConstraint && primary) sel.constraints.push({ c: r.versionConstraint, source: r.source });
    else if (r.versionConstraint && !primary) warnings.push(`${cap}${r.versionConstraint} is provided by ${providerId}; constraint delegated to native package manager`);
    if (isNew) for (const dep of comp.spec.requires) queue.push({ ...dep, capability: registry.alias(dep.capability), classification: "approved", requiredFor: "build", source: { kind: "component", ref: providerId } });
  }

  // version resolution
  const nodes: ResolvedNode[] = [];
  for (const [id, sel] of [...selected].sort(([a], [b]) => a.localeCompare(b))) {
    const c = sel.component;
    const cs = sel.constraints.map((x) => x.c);
    // prefer the registry default (LTS) when it satisfies every constraint; otherwise the highest satisfying version
    const dflt = c.spec.defaultVersion && cs.every((x) => satisfies(c.spec.defaultVersion!, x)) ? c.spec.defaultVersion : undefined;
    let v = dflt ?? (cs.length ? maxSatisfying(c.spec.versions, cs) : [...c.spec.versions].sort(compare).at(-1)!);
    if (!v) {
      conflicts.push({
        capability: c.spec.provides[0], kind: "version",
        detail: `no available ${id} version satisfies ${cs.join(" ∧ ")} (available: ${c.spec.versions.join(", ")})`,
        constraints: sel.constraints.map((x) => ({ constraint: x.c, source: x.source })),
        resolutionOptions: ["Prefer the declared manifest constraint and record an approved override", "Split work into separate environments", "Propose and certify an additional component version"],
      });
      v = c.spec.defaultVersion ?? [...c.spec.versions].sort(compare).at(-1)!;
    }
    nodes.push({ componentId: id, category: c.metadata.category, resolvedVersion: v, provides: c.spec.provides, dependsOn: [], reasons: sel.reasons, optional: sel.optional, lifecycle: c.metadata.lifecycle });
  }
  // edges
  const edges: DependencyGraph["edges"] = [];
  for (const n of nodes) {
    for (const dep of registry.get(n.componentId)!.spec.requires) {
      const to = capProvider.get(registry.alias(dep.capability));
      if (to && to !== n.componentId) { edges.push({ from: n.componentId, to, capability: dep.capability }); n.dependsOn.push(to); }
    }
    n.dependsOn = [...new Set(n.dependsOn)].sort();
  }
  // incompatibilities
  for (const n of nodes) for (const x of registry.get(n.componentId)!.spec.conflicts ?? []) if (selected.has(x)) conflicts.push({ capability: n.provides[0], kind: "incompatible", detail: `${n.componentId} is incompatible with ${x}`, constraints: [], resolutionOptions: ["Split environments", "Select an alternative provider"] });
  // cycle detection
  const color = new Map<string, number>();
  const visit = (id: string, path: string[]) => {
    color.set(id, 1);
    for (const e of edges.filter((e) => e.from === id)) {
      if (color.get(e.to) === 1) conflicts.push({ capability: e.capability, kind: "cycle", detail: `dependency cycle: ${[...path, id, e.to].join(" → ")}`, constraints: [], resolutionOptions: ["Fix component declarations in the registry"] });
      else if (!color.get(e.to)) visit(e.to, [...path, id]);
    }
    color.set(id, 2);
  };
  for (const n of nodes) if (!color.get(n.componentId)) visit(n.componentId, []);

  nodes.sort((a, b) => (LAYER[a.category] ?? 9) - (LAYER[b.category] ?? 9) || a.componentId.localeCompare(b.componentId));
  return { platform, nodes, edges: edges.sort((a, b) => (a.from + a.to).localeCompare(b.from + b.to)), conflicts, pendingApprovals, warnings: [...new Set(warnings)].sort() };
}
