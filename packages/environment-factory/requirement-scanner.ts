import type { Requirement, RepositoryProfile, WorkPackage, DependencyFact, HarnessId } from "../contracts/index.ts";
import type { ComponentRegistry } from "./component-registry.ts";
import type { Policy } from "../policy-engine/policy.ts";
import { globsOverlap } from "../common/glob.ts";

export interface RequirementInputs {
  profile?: RepositoryProfile;
  workPackage?: WorkPackage;
  harness: HarnessId;
  skills: string[];
  capabilities: string[];
  policy: Policy;
  isolation: "standard" | "dedicated" | "restricted";
  network?: string;
  approvals?: string[];
  extra?: Requirement[];
}

const factToReq = (f: DependencyFact, approved: boolean): Requirement => ({
  capability: f.capability,
  versionConstraint: f.versionConstraint,
  requiredFor: f.requiredFor,
  classification: approved && f.classification === "inferred" ? "approved" : f.classification,
  source: { kind: "repository", ref: f.source.repositoryId, path: f.source.path, lineRange: f.source.lineRange },
  conditions: f.conditions,
});

const SERVICE_PREFIXES = ["database.", "cache.", "broker."];

/**
 * Requirement extraction from the six dependency sources (§8.1):
 * repository · work package · coding harness · skill · capability · execution policy.
 *
 * Repository facts are split into *primary* facts (manifests inside the work package's writable scope)
 * and *refinement* facts (CI, Dockerfiles, compose, root manifests of a monorepo) which only tighten
 * version constraints for capabilities required by another source. This is what makes a backend
 * package in a React/Java monorepo not receive Node, per §53.1.
 */
export function collectRequirements(inp: RequirementInputs, registry: ComponentRegistry): Requirement[] {
  const reqs: Requirement[] = [];
  const approvals = new Set(inp.approvals ?? []);
  const wp = inp.workPackage;
  const writable = wp?.spec.scope.writable ?? [];
  const monorepo = (inp.profile?.modules.length ?? 0) > 1;

  // ── work package ──
  const wpCaps = new Set<string>(wp?.spec.capabilities ?? []);
  if (wp) {
    const typeCaps: Record<string, string[]> = { e2e: ["testing.e2e", "browser.automation"], testing: [], analysis: ["search.code"], data: [], implementation: [], bootstrap: [], repair: [] };
    for (const c of typeCaps[wp.spec.type] ?? []) reqs.push({ capability: c, requiredFor: "test", classification: "declared", source: { kind: "work-package", ref: wp.metadata.id } });
  }
  // ── capabilities (work package + agent) ──
  for (const c of new Set([...wpCaps, ...inp.capabilities])) reqs.push({ capability: registry.alias(c), classification: "declared", requiredFor: "development", source: { kind: "capability", ref: wp?.metadata.id ?? "agent" } });
  // ── harness ──
  reqs.push({ capability: `harness.${inp.harness}`, classification: "declared", requiredFor: "development", source: { kind: "harness", ref: inp.harness } });
  // ── skills ──
  for (const s of inp.skills) {
    const spec = wp?.spec.skillLock?.find(skill => skill.id === s) ?? registry.skill(s);
    if (!spec) { reqs.push({ capability: `skill.${s}`, classification: "declared", source: { kind: "skill", ref: s } }); continue; }
    for (const r of spec.requires) reqs.push({ ...r, capability: registry.alias(r.capability), classification: "declared", requiredFor: "development", source: { kind: "skill", ref: `${s}@${spec.version}` } });
  }
  // ── policy ──
  if ((inp.network ?? inp.policy.defaultNetwork) === "restricted") reqs.push({ capability: "network.egress-proxy", classification: "approved", requiredFor: "development", source: { kind: "policy", ref: `${inp.policy.id}@${inp.policy.revision}` } });

  // ── repository ──
  const directlyRequired = () => new Set(reqs.map((r) => registry.alias(r.capability)));
  const facts = wp?.spec.output === "report" ? [] : inp.profile?.facts ?? [];
  const isRefinementSource = (f: DependencyFact) =>
    f.source.path.startsWith(".github/") || /Dockerfile/.test(f.source.path) || /compose/.test(f.source.path) || f.requiredFor === "deployment";
  const inScope = (f: DependencyFact) => {
    if (!writable.length || !monorepo) return true;
    const dir = f.source.path.includes("/") ? f.source.path.slice(0, f.source.path.lastIndexOf("/") + 1) : "";
    if (!dir) return f.capability === "git.local" || f.capability === "git.lfs" || f.capability === "git.submodules";
    return writable.some((g) => globsOverlap(g, `${dir}**`) || globsOverlap(`${dir}**`, g));
  };
  const primary = facts.filter((f) => !isRefinementSource(f) && inScope(f) && !SERVICE_PREFIXES.some((p) => f.capability.startsWith(p)));
  for (const f of primary) {
    if (f.classification === "inferred" && !wpNeeds(f.capability)) continue;
    reqs.push(factToReq(f, approvals.has(f.capability)));
  }
  // service facts & refinement facts: only when the capability is required by some other source
  const required = directlyRequired();
  for (const f of facts) {
    if (primary.includes(f)) continue;
    const cap = registry.alias(f.capability);
    if (!required.has(cap)) continue;
    reqs.push({ ...factToReq(f, approvals.has(f.capability)), classification: f.classification === "inferred" && !approvals.has(f.capability) ? "inferred" : f.classification === "inferred" ? "approved" : f.classification });
  }
  for (const e of inp.extra ?? []) reqs.push(e);
  return reqs.map((r) => ({ ...r, capability: registry.alias(r.capability) }));

  function wpNeeds(cap: string) { return wpCaps.has(cap) || inp.skills.some((s) => registry.skill(s)?.requires.some((r) => registry.alias(r.capability) === cap)); }
}
