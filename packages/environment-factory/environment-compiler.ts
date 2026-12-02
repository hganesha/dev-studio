import type { DependencyGraph, EnvironmentLock, EnvironmentPlan, Requirement, WorkPackage, WorkloadProfileId } from "../contracts/index.ts";
import { API_VERSION } from "../contracts/index.ts";
import { digestOf } from "../common/canonical.ts";
import { WORKLOAD_PROFILES } from "../execution-runtime/capacity.ts";
import type { ComponentRegistry } from "./component-registry.ts";

export function workloadProfileFor(wp?: WorkPackage, graph?: DependencyGraph): WorkloadProfileId {
  if (wp?.spec.execution.workloadProfile) return wp.spec.execution.workloadProfile;
  if (graph?.nodes.some((n) => n.componentId === "hardware.gpu")) return "gpu";
  if (graph?.platform.os === "darwin") return "apple-native";
  if (wp?.spec.type === "analysis") return "repository-analysis";
  if (wp?.spec.type === "e2e") return graph?.nodes.some((n) => n.componentId === "runtime.java") ? "build-intensive" : "browser-testing";
  if (wp?.spec.type === "data") return "data-engineering";
  return "standard-implementation";
}

/** environmentCompiler.compile (§11.2) → infrastructure-independent Environment IR (§12). */
export function compileLogicalPlan(a: {
  id: string; revision: number; requirements: Requirement[]; graph: DependencyGraph; lock: EnvironmentLock; registry: ComponentRegistry;
  repository: string; commit: string; workPackage?: WorkPackage; isolation: "standard" | "dedicated" | "restricted"; network: string;
}): EnvironmentPlan {
  const { graph, registry } = a;
  const by = (cats: string[]) => graph.nodes.filter((n) => cats.includes(n.category)).map((n) => ({ component: n.componentId, version: n.resolvedVersion }));
  const base = graph.nodes.find((n) => n.category === "os");
  const harness = graph.nodes.find((n) => n.category === "harness");
  const profile = workloadProfileFor(a.workPackage, graph);
  const sizing = { ...WORKLOAD_PROFILES[profile], ...(a.workPackage?.spec.execution.resources ?? {}) };
  const verification = [...new Set(graph.nodes.flatMap((n) => registry.get(n.componentId)!.spec.verification.map((v) => v.probe)))];
  verification.push("repository.hydrated", "workspace.isolated");
  const body: Omit<EnvironmentPlan, "metadata"> = {
    apiVersion: API_VERSION, kind: "EnvironmentPlan",
    source: { repository: a.repository, commit: a.commit, workPackage: a.workPackage?.metadata.id },
    platform: graph.platform,
    base: { component: base?.componentId ?? "unresolved", version: base?.resolvedVersion ?? "-" },
    toolchains: by(["runtime", "build"]),
    harness: harness ? { component: harness.componentId, version: harness.resolvedVersion } : undefined,
    capabilities: [...new Set(a.requirements.filter((r) => ["capability", "work-package", "skill"].includes(r.source?.kind ?? "")).map((r) => r.capability))].sort(),
    utilities: by(["utility", "capability", "testing", "library", "security", "hardware", "external"]),
    services: graph.nodes.filter((n) => n.category === "service").map((n) => ({ component: n.componentId, version: n.resolvedVersion, isolation: "per-workspace" as const })),
    resources: { cpu: sizing.cpu, memoryGB: sizing.memoryGB, diskGB: sizing.diskGB, gpu: profile === "gpu" ? 1 : undefined, profile },
    security: { profile: a.isolation, network: a.network as EnvironmentPlan["security"]["network"], secrets: "brokered", privileged: graph.nodes.some((n) => registry.get(n.componentId)!.spec.security.privileged) },
    lifecycle: { mode: "ephemeral", checkpoint: "enabled", ttlMinutes: Math.max(60, (a.workPackage?.spec.execution.timeoutMinutes ?? 60) * 2) },
    verification,
  };
  // the logical digest excludes the plan id so identical inputs produce an identical plan digest (§11.2)
  return { ...body, metadata: { id: a.id, revision: a.revision, digest: digestOf({ ...body, lock: a.lock.environmentDigest }) } };
}
