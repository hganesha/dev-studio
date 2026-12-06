import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import YAML from "yaml";
import { bridgeInstall } from "../studio-tools/bridge-image.ts";
import { ROOT, DATA_DIR, readJson, writeJsonAtomic } from "../common/fsutil.ts";
import { digestOf, sha256, nowIso } from "../common/canonical.ts";
import { parseVersion } from "../common/semver.ts";
import type { EnvironmentComponent, ComponentLifecycle, SkillSpec, DependencyGraph, EnvironmentLock, Platform } from "../contracts/index.ts";
import { API_VERSION, COMPILER_VERSION, platformKey } from "../contracts/index.ts";

const LIFECYCLE_ORDER: ComponentLifecycle[] = ["proposed", "validated", "certified", "active", "deprecated", "retired"];
const LIFECYCLE_RANK: Record<ComponentLifecycle, number> = { active: 5, certified: 4, validated: 3, proposed: 1, deprecated: 0, retired: -1 };

/** Raw YAML → canonical EnvironmentComponent (§10.2). */
function normalize(raw: any): EnvironmentComponent {
  return {
    apiVersion: API_VERSION,
    kind: "EnvironmentComponent",
    metadata: { id: raw.id, version: raw.specVersion ?? "1.0.0", category: raw.category, lifecycle: raw.lifecycle ?? "certified", provenance: raw.provenance ?? "registries/components (seed)", description: raw.description },
    spec: {
      ...(raw.harnessSettings && { harnessSettings: raw.harnessSettings }),
      provides: raw.provides ?? [raw.id],
      versions: (raw.versions ?? ["1.0.0"]).map(String),
      defaultVersion: raw.defaultVersion,
      requires: (raw.requires ?? []).map((r: any) => ({ capability: r.capability, versionConstraint: r.version, optional: !!r.optional })),
      conflicts: raw.conflicts ?? [],
      platforms: raw.platforms ?? ["linux-amd64"],
      preference: raw.preference ?? 0,
      bindings: { docker: raw.docker, native: raw.native, vm: raw.vm ?? { provisionerRef: `provisioners/${raw.id}` }, service: raw.service },
      verification: raw.verification ?? [],
      security: { privileged: !!raw.privileged, networkProfile: raw.network ?? "approved-registry", classification: raw.privileged ? "elevated" : "standard" },
      lifecycle: { cacheable: raw.cacheable ?? true, immutable: true },
      ...(raw.delegated ? { delegated: true } : {}),
      ...(raw.hardware ? { hardware: raw.hardware } : {}),
    } as EnvironmentComponent["spec"],
  };
}

export function renderTemplate(s: string, version: string): string {
  const p = parseVersion(version) ?? [0, 0, 0];
  return s.replaceAll("{{version}}", version).replaceAll("{{major}}", String(p[0])).replaceAll("{{minor}}", String(p[1]));
}

/** Environment Component Registry (§10) with governed lifecycle (§10.3). */
export class ComponentRegistry {
  private components = new Map<string, EnvironmentComponent>();
  private skills = new Map<string, SkillSpec>();
  aliases: Record<string, string> = {};
  revision = "";
  private overlayPath: string;
  audit: { at: string; componentId: string; from: string; to: string; actor: string }[] = [];

  constructor(private dir = resolve(ROOT, "registries"), dataDir = DATA_DIR) {
    this.overlayPath = resolve(dataDir, "registry-overlay.json");
    this.load();
  }

  load() {
    this.components.clear();
    const raws: string[] = [];
    const compDir = resolve(this.dir, "components");
    for (const f of readdirSync(compDir).filter((f) => f.endsWith(".yaml")).sort()) {
      const text = readFileSync(resolve(compDir, f), "utf8"); raws.push(text);
      for (const raw of YAML.parse(text) ?? []) this.components.set(raw.id, normalize(raw));
    }
    const overlay = readJson<{ components: any[]; lifecycle: Record<string, ComponentLifecycle>; audit: any[] }>(this.overlayPath, { components: [], lifecycle: {}, audit: [] });
    for (const raw of overlay.components) this.components.set(raw.id, normalize(raw));
    for (const [id, lc] of Object.entries(overlay.lifecycle)) { const c = this.components.get(id); if (c) c.metadata.lifecycle = lc; }
    this.audit = overlay.audit;
    raws.push(JSON.stringify(overlay));
    const skillsText = readFileSync(resolve(this.dir, "skills/skills.yaml"), "utf8"); raws.push(skillsText);
    for (const s of YAML.parse(skillsText) ?? []) this.skills.set(s.id, { id: s.id, version: s.version, description: s.description, procedure: s.procedure ?? [s.description], verifier: s.verifier, workflow: s.workflow, inputs: s.inputs, output: s.output, bundle: s.bundle, workflows: s.workflows, requires: (s.requires ?? []).map((r: any) => ({ capability: r.capability, versionConstraint: r.version })) });
    this.aliases = YAML.parse(readFileSync(resolve(this.dir, "capabilities/aliases.yaml"), "utf8")) ?? {};
    this.revision = `reg-${sha256(raws.join("\n")).slice(0, 16)}`;
  }

  list() { return [...this.components.values()].sort((a, b) => a.metadata.id.localeCompare(b.metadata.id)); }
  get(id: string) { return this.components.get(id); }
  skill(id: string) { return this.skills.get(id); }
  listSkills() { return [...this.skills.values()]; }
  alias(cap: string) { return this.aliases[cap] ?? cap; }

  /** All components providing a capability, best first (preference → lifecycle → id). */
  providersOf(capability: string, platform?: Platform): EnvironmentComponent[] {
    const cap = this.alias(capability);
    return this.list()
      .filter((c) => c.spec.provides.includes(cap) || c.metadata.id === cap)
      .filter((c) => !platform || c.spec.platforms.includes(platformKey(platform)))
      .sort((a, b) => (b.spec.preference ?? 0) - (a.spec.preference ?? 0) || LIFECYCLE_RANK[b.metadata.lifecycle] - LIFECYCLE_RANK[a.metadata.lifecycle] || a.metadata.id.localeCompare(b.metadata.id));
  }

  recipeFor(c: EnvironmentComponent, version: string) {
    const b = c.spec.bindings;
    return {
      docker: b.docker ? { ...b.docker, image: b.docker.image && renderTemplate(b.docker.image, version), run: [
        ...(b.docker.run ?? []).map((r) => renderTemplate(r, version)),
        ...(b.docker.layer === "harness" ? bridgeInstall : []),
      ] } : undefined,
      native: b.native, service: b.service ? { ...b.service, image: renderTemplate(b.service.image, version) } : undefined,
    };
  }

  /** componentRegistry.pin(graph) (§11.2) → exact, digest-addressed lock (§13). */
  pin(graph: DependencyGraph, extras: { applicationLockfileDigests: string[]; verificationPlanRef: string; policyDecisionRef: string }): EnvironmentLock {
    const components = graph.nodes.map((n) => {
      const c = this.get(n.componentId)!;
      const recipe = this.recipeFor(c, n.resolvedVersion);
      return {
        componentId: n.componentId,
        resolvedVersion: n.resolvedVersion,
        artifactDigest: digestOf({ id: c.metadata.id, specVersion: c.metadata.version, version: n.resolvedVersion, provides: c.spec.provides }),
        recipeDigest: digestOf(recipe),
        dependencies: [...n.dependsOn].sort(),
      };
    }).sort((a, b) => a.componentId.localeCompare(b.componentId));
    const base = graph.nodes.find((n) => n.category === "os");
    const baseImage = base && this.get(base.componentId)?.spec.bindings.docker?.image;
    const core = {
      schemaVersion: "devstudio.lock/v1",
      compilerVersion: COMPILER_VERSION,
      registryRevision: this.revision,
      platform: { os: graph.platform.os, architecture: graph.platform.architecture },
      // Base image digests are resolved against the OCI registry at materialization; offline we record the recipe digest.
      baseImageDigest: base && baseImage ? digestOf({ image: renderTemplate(baseImage, base.resolvedVersion), platform: graph.platform }) : undefined,
      components,
      applicationLockfileDigests: [...extras.applicationLockfileDigests].sort(),
    };
    return { ...core, environmentDigest: digestOf(core), verificationPlanRef: extras.verificationPlanRef, policyDecisionRef: extras.policyDecisionRef };
  }

  /** Agents may propose components but never certify/promote them (§10.3). */
  propose(raw: any, actor: { type: "human" | "agent" | "system"; identity: string }) {
    const overlay = readJson<any>(this.overlayPath, { components: [], lifecycle: {}, audit: [] });
    overlay.components = overlay.components.filter((c: any) => c.id !== raw.id).concat([{ ...raw, lifecycle: "proposed", provenance: `proposed by ${actor.type}:${actor.identity}` }]);
    overlay.audit.push({ at: nowIso(), componentId: raw.id, from: "-", to: "proposed", actor: `${actor.type}:${actor.identity}` });
    writeJsonAtomic(this.overlayPath, overlay); this.load();
    return this.get(raw.id)!;
  }

  transition(id: string, to: ComponentLifecycle, actor: { type: "human" | "agent" | "system"; identity: string }) {
    const c = this.get(id); if (!c) throw new Error(`unknown component ${id}`);
    const from = c.metadata.lifecycle;
    if (actor.type === "agent" && LIFECYCLE_ORDER.indexOf(to) >= LIFECYCLE_ORDER.indexOf("certified")) throw new Error("An agent may suggest a component but may not certify or promote it. A person has to do that.");
    const fi = LIFECYCLE_ORDER.indexOf(from), ti = LIFECYCLE_ORDER.indexOf(to);
    if (ti !== fi + 1) throw new Error(`invalid lifecycle transition ${from} → ${to}`);
    const overlay = readJson<any>(this.overlayPath, { components: [], lifecycle: {}, audit: [] });
    overlay.lifecycle[id] = to;
    overlay.audit.push({ at: nowIso(), componentId: id, from, to, actor: `${actor.type}:${actor.identity}` });
    writeJsonAtomic(this.overlayPath, overlay); this.load();
    return this.get(id)!;
  }
}
