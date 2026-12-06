import type { EnvironmentLock, EnvironmentPlan, PhysicalRuntimePlan, RunnerRegistration, RuntimeKind, DependencyGraph } from "../contracts/index.ts";
import { SERVICE_RESERVATION } from "../contracts/index.ts";
import { satisfies } from "../common/semver.ts";
import { newId } from "../common/canonical.ts";
import type { Policy } from "../policy-engine/policy.ts";
import type { ComponentRegistry } from "./component-registry.ts";
import { cacheKeys, materializeArtifacts, ImageIndex } from "./image-materializer.ts";

/** The endpoints a harness reaches when its run is bound to no model connection (legacy routing, unchanged). */
const MODEL_ENDPOINTS: Record<string, string[]> = {
  "harness.codex": ["api.openai.com"],
  "harness.claude": ["api.anthropic.com"],
};

const NATIVE_EXEMPT = new Set(["os", "service", "security", "external"]);

/**
 * Physical runtime planner (§18.1): stage 1 eligibility filtering on mandatory constraints,
 * stage 2 optimization. The optimizer never trades a mandatory security/compatibility requirement for cost or latency.
 */
export function bindRuntime(a: {
  logicalPlan: EnvironmentPlan; lock: EnvironmentLock; graph: DependencyGraph; policy: Policy; registry: ComponentRegistry;
  runnerInventory: RunnerRegistration[]; requireLive?: boolean; imageIndex?: ImageIndex; preferRuntime?: RuntimeKind; requiredRuntime?: RuntimeKind;
  /** wave2-B2: the bound model connection's hosts, which replace the harness's fixed endpoints */
  modelHosts?: string[];
  /** model-broker: the runners where Studio's model proxy signs requests with the bound connection's key */
  modelBroker?: { connectionId: string; runnerIds: string[] };
}): PhysicalRuntimePlan {
  const { logicalPlan: plan, lock, graph, registry } = a;
  const { imageKey, dependencyCacheKey } = cacheKeys(lock);
  const allowedRuntimes = a.policy.isolation[plan.security.profile] ?? [];
  const hwNeeds = graph.nodes.map((n) => (registry.get(n.componentId)!.spec as any).hardware).filter(Boolean) as string[];
  if (graph.nodes.some((n) => n.componentId === "build.xcode") && plan.platform.os === "darwin") hwNeeds.push("simulator.ios");
  const idx = a.imageIndex ?? new ImageIndex();
  const indexHit = idx.has(imageKey);

  const services = graph.nodes.filter(node => node.category === "service").map(node => ({
    node, recipe: registry.recipeFor(registry.get(node.componentId)!, node.resolvedVersion).service,
  }));
  const requiredServices = services.filter(service => !service.node.optional);
  const serviceSpecs = requiredServices.flatMap(({ node, recipe }) => recipe?.healthcheck ? [{ componentId: node.componentId, ...recipe }] : []);
  const modelHosts = plan.security.network === "approved-model-endpoints"
    // wave2-B2: a connection's hosts, plus the harness's own endpoints: where the run keeps the runner's key (an integration
    // that cannot take a base URL, or a runner Studio's proxy does not sign for), the harness still calls its own provider.
    ? [...new Set([...(a.modelHosts ?? []), ...(MODEL_ENDPOINTS[plan.harness?.component ?? ""] ?? [])])]
    : [];
  // model-broker: where Studio's proxy signs requests with the connection's key, the harness calls the proxy's broker route and
  // the proxy reaches the connection's hosts only.
  const brokeredOn = (runnerId: string, runtime: RuntimeKind) => runtime === "docker" && !!modelHosts.length && !!a.modelHosts?.length &&
    !!a.modelBroker?.runnerIds.includes(runnerId);
  const candidates: PhysicalRuntimePlan["candidates"] = [];
  for (const r of a.runnerInventory) {
    for (const runtime of r.runtimes) {
      const rej: string[] = [];
      if (a.requiredRuntime && runtime !== a.requiredRuntime) rej.push("approved runtime requires " + a.requiredRuntime);
      if (r.platform.os !== plan.platform.os || r.platform.architecture !== plan.platform.architecture) rej.push(`platform ${r.platform.os}-${r.platform.architecture} ≠ ${plan.platform.os}-${plan.platform.architecture}`);
      if (!allowedRuntimes.includes(runtime)) rej.push(`runtime ${runtime} not permitted for isolation profile '${plan.security.profile}'`);
      if (runtime === "native" && r.poolId === "local" && !a.policy.trustedLocalNative) rej.push("native local execution not trusted by policy");
      if (!r.securityProfiles.includes(plan.security.profile)) rej.push(`security profile '${plan.security.profile}' unsupported`);
      if (!r.networkProfiles.includes(plan.security.network)) rej.push(`network profile '${plan.security.network}' unsupported`);
      for (const h of hwNeeds) if (!r.hardwareCapabilities.includes(h)) rej.push(`hardware '${h}' unavailable`);
      if (hwNeeds.includes("simulator.ios") && r.capacity.iosSimulators !== undefined && r.capacity.iosSimulators <= (r.reserved?.iosSimulators ?? 0)) {
        rej.push("no idle iOS simulator capacity");
      }
      if (plan.security.privileged) rej.push("privileged environments are never scheduled");
      const freeCpu = r.capacity.cpu - (r.reserved?.cpu ?? 0), freeMem = r.capacity.memoryGB - (r.reserved?.memoryGB ?? 0);
      const sidecars = runtime === "docker" ? serviceSpecs.length : 0;
      const requiredCpu = plan.resources.cpu + sidecars * SERVICE_RESERVATION.cpu + (runtime === "docker" && modelHosts.length ? 0.25 : 0);
      const requiredMemory = plan.resources.memoryGB + sidecars * SERVICE_RESERVATION.memoryGB + (runtime === "docker" && modelHosts.length ? 96 / 1024 : 0);
      if (freeCpu < requiredCpu || freeMem < requiredMemory) rej.push(`insufficient capacity: free ${freeCpu} vCPU / ${freeMem} GB < ${requiredCpu} vCPU / ${requiredMemory} GB`);
      if ((plan.resources.gpu ?? 0) > (r.capacity.gpu ?? 0)) rej.push("no GPU capacity");
      if (r.status !== "ready") rej.push(`runner status ${r.status}`);
      if (a.requireLive && r.declaredOnly) rej.push("declared pool member — no live runner daemon registered");
      if (a.requireLive && r.executionUnavailable) rej.push(r.executionUnavailable);
      if (plan.security.network === "approved-model-endpoints" && (runtime !== "docker" || !modelHosts.length)) {
        rej.push("restricted model egress requires Docker and a configured harness endpoint allowlist");
      }
      if (runtime === "native" && requiredServices.length) rej.push("required services need an isolated container network");
      if (runtime === "docker" && requiredServices.some(({ recipe }) => !recipe?.healthcheck)) {
        rej.push("required service has no trusted health check");
      }
      if (runtime === "native") {
        for (const n of graph.nodes) {
          if (NATIVE_EXEMPT.has(n.category) || (registry.get(n.componentId)!.spec as any).delegated || n.componentId === "harness.fixture" || n.category === "capability") continue;
          const inst = r.installedComponents.find((c) => c.componentId === n.componentId);
          const constraints = [...new Set(n.reasons.map((x) => x.constraint).filter(Boolean) as string[])];
          if (!inst) rej.push(`native toolchain missing: ${n.componentId}@${n.resolvedVersion}`);
          else if (!constraints.every((c) => satisfies(inst.version, c))) rej.push(`native ${n.componentId} ${inst.version} violates ${constraints.join(" ∧ ")}`);
        }
      }
      const eligible = rej.length === 0;
      let score: number | undefined, breakdown: Record<string, number> | undefined;
      if (eligible) {
        const cached = r.cachedImages.includes(imageKey) || (runtime !== "native" && indexHit);
        breakdown = {
          capacity: Math.min(1, (freeCpu - requiredCpu) / Math.max(1, r.capacity.cpu)) * 20,
          latency: Math.max(0, 25 - (r.provisioningSeconds ?? 5) / 4),
          cache: cached ? 20 : runtime === "native" ? 15 : 0,
          cost: Math.max(0, 15 - (r.costPerHour ?? 0) * 8),
          locality: r.poolId === "local" ? 10 : 0,
          liveness: r.declaredOnly ? -5 : 10,
          preference: a.preferRuntime === runtime ? 30 : 0,
        };
        score = Math.round(Object.values(breakdown).reduce((s, v) => s + v, 0) * 10) / 10;
      }
      candidates.push({ runnerId: r.runnerId, runtime, eligible, score, rejections: rej, breakdown });
    }
  }
  candidates.sort((x, y) => Number(y.eligible) - Number(x.eligible) || (y.score ?? 0) - (x.score ?? 0) || x.runnerId.localeCompare(y.runnerId));
  const best = candidates.find((c) => c.eligible);
  const runner = best && a.runnerInventory.find((r) => r.runnerId === best.runnerId);
  const runtime = best?.runtime ?? "docker";
  const cacheStatus: PhysicalRuntimePlan["cacheStatus"] = runtime === "native" ? "not-applicable" : runner?.cachedImages.includes(imageKey) || indexHit ? "hit" : "miss";
  const devcontainer = graph.nodes.some((n) => n.componentId === "environment.devcontainer");
  return {
    id: newId("PRP"),
    environmentDigest: lock.environmentDigest, platform: plan.platform,
    runtime, runnerId: best?.runnerId ?? "unbound", poolId: runner?.poolId ?? "-",
    imageKey, dependencyCacheKey, cacheStatus,
    reuseStrategy: runtime === "native" ? "native-toolchain" : cacheStatus === "hit" ? "exact-image" : devcontainer ? "repository-environment" : "component-composition",
    resources: plan.resources,
    serviceSpecs,
    modelHosts: runtime === "docker" && modelHosts.length ? best && brokeredOn(best.runnerId, runtime) ? [...new Set(a.modelHosts)] : modelHosts : undefined,
    ...(best && brokeredOn(best.runnerId, runtime) && { modelBroker: { connectionId: a.modelBroker!.connectionId } }), // model-broker
    candidates,
    artifacts: materializeArtifacts(graph, lock, plan, registry, imageKey),
    estimatedProvisioningSeconds: !runner ? 0 : runtime === "native" ? 2 : cacheStatus === "hit" ? (runner.provisioningSeconds ?? 10) + 5 : (runner.provisioningSeconds ?? 10) + 240,
  };
}
