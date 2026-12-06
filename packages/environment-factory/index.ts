import type { CompiledEnvironment, HarnessId, NetworkRemedy, Platform, Requirement, RepositoryProfile, RunnerRegistration, RuntimeKind, WorkPackage } from "../contracts/index.ts";
import { digestOf, newId, nowIso } from "../common/canonical.ts";
import { ComponentRegistry } from "./component-registry.ts";
import { collectRequirements } from "./requirement-scanner.ts";
import { resolveDependencies } from "./dependency-resolver.ts";
import { compileLogicalPlan } from "./environment-compiler.ts";
import { bindRuntime } from "./runtime-planner.ts";
import { ImageIndex } from "./image-materializer.ts";
import { evaluatePolicy, type Policy } from "../policy-engine/policy.ts";

export interface EnvironmentRequest {
  repositoryId: string;
  profile?: RepositoryProfile;
  commit: string;
  workPackage?: WorkPackage;
  harness: HarnessId;
  skills?: string[];
  capabilities?: string[];
  isolation?: "standard" | "dedicated" | "restricted";
  network?: string;
  approvals?: string[];
  platform?: Platform;
  runnerId?: string;
  extra?: Requirement[];
  requireLive?: boolean;
  preferRuntime?: RuntimeKind;
  requiredRuntime?: RuntimeKind;
  revision?: number;
  environmentId?: string;
  /** wave2-B2: the hosts of the run's bound model connection; they replace the harness's fixed endpoints for model egress */
  modelHosts?: string[];
  /**
   * model-broker: Studio's model proxy can sign this run's requests with the bound connection's key on these (local) runners,
   * so a Docker run there reaches the connection's hosts only.
   */
  modelBroker?: { connectionId: string; runnerIds: string[] };
}

/**
 * compileEnvironment (§11.2): collect → resolve → policy → pin → compile IR → bind physical runtime.
 * Same normalized inputs + registry revision ⇒ identical logical plan digest and lock digest.
 */
export class EnvironmentFactory {
  constructor(public registry: ComponentRegistry, public policy: Policy, private runners: () => RunnerRegistration[], public images = new ImageIndex()) {}

  compile(req: EnvironmentRequest): CompiledEnvironment {
    const isolation = req.isolation ?? req.workPackage?.spec.execution.isolation ?? "standard";
    const network = req.network ?? this.policy.defaultNetwork;
    const requirements = collectRequirements({
      profile: req.profile, workPackage: req.workPackage, harness: req.harness,
      skills: req.skills ?? req.workPackage?.spec.skills ?? [], capabilities: req.capabilities ?? [],
      policy: this.policy, isolation, network, approvals: req.approvals, extra: req.extra,
    }, this.registry);
    const runners = this.runners().filter(runner => !req.runnerId || runner.runnerId === req.runnerId);
    const selectedPlatform = req.platform ?? (req.runnerId ? runners[0]?.platform : undefined);
    const graph = resolveDependencies(requirements, this.registry, { platform: selectedPlatform, approvals: req.approvals });
    const policy = evaluatePolicy(graph, this.policy, this.registry, { approvals: req.approvals });
    const base: CompiledEnvironment = { requirements, graph, policy, status: "blocked", blockedReasons: [], compiledAt: nowIso() };
    if (!policy.allowed) {
      base.blockedReasons = policy.decisions.filter((d) => d.effect !== "allow" && d.rule !== "inferred.requires-approval").map((d) => `${d.subject}: ${d.reason}`);
      return base;
    }
    const lockfiles = (req.profile?.facts ?? []).filter((f) => f.classification === "observed" && /lock|\.sum$/.test(f.source.path)).map((f) => digestOf({ path: f.source.path, commit: f.source.commitSha }));
    const verificationPlanRef = digestOf(graph.nodes.map((n) => this.registry.get(n.componentId)!.spec.verification));
    const id = req.environmentId ?? newId("ENV");
    const pin = (inventory: RunnerRegistration[]) => {
      const lock = this.registry.pin(graph, { applicationLockfileDigests: [...new Set(lockfiles)], verificationPlanRef, policyDecisionRef: policy.id });
      const logicalPlan = compileLogicalPlan({
        id, revision: req.revision ?? 1, requirements, graph, lock, registry: this.registry,
        repository: req.repositoryId, commit: req.commit, workPackage: req.workPackage, isolation, network,
      });
      const physicalPlan = bindRuntime({ logicalPlan, lock, graph, policy: this.policy, registry: this.registry, runnerInventory: inventory,
        requireLive: req.requireLive, imageIndex: this.images, preferRuntime: req.preferRuntime, requiredRuntime: req.requiredRuntime,
        modelHosts: req.modelHosts, modelBroker: req.modelBroker }); // wave2-B2, model-broker
      return { lock, logicalPlan, physicalPlan };
    };
    let { lock, logicalPlan, physicalPlan } = pin(runners);
    const native = physicalPlan.runtime === "native" && runners.find(r => r.runnerId === physicalPlan.runnerId);
    if (native) {
      for (const n of graph.nodes) {
        const observed = native.installedComponents.find(c => c.componentId === n.componentId);
        if (observed && this.registry.get(n.componentId)?.spec.bindings.native?.versionRegex) n.resolvedVersion = observed.version;
      }
      const pinned = pin([{ ...native, runtimes: ["native"] }]);
      lock = pinned.lock;
      logicalPlan = pinned.logicalPlan;
      physicalPlan = { ...pinned.physicalPlan, candidates: physicalPlan.candidates };
    }
    const unbound = physicalPlan.runnerId === "unbound";
    const remedy = unbound ? this.networkRemedy(physicalPlan.candidates, runners, network) : undefined;
    return { ...base, lock, logicalPlan, physicalPlan, status: unbound && req.requireLive ? "blocked" : "compiled", blockedReasons: unbound ? [...new Set(physicalPlan.candidates.flatMap(c => c.rejections.map(reason => c.runnerId + ": " + reason)))].concat(runners.length ? [] : ["No runner registered for " + (req.runnerId ?? "this target")]) : [], remedy };
  }

  /** The profile a person may consent to instead of `wanted`, when `runner` supports it and policy permits it. */
  private alternativeNetwork(runner: RunnerRegistration, wanted: string): string | undefined {
    return ["approved-registry"].find(alt => alt !== wanted && runner.networkProfiles.includes(alt) && this.policy.allowedNetworkProfiles.includes(alt));
  }

  private remedyFor(runner: RunnerRegistration, wanted: string): NetworkRemedy | undefined {
    const alt = this.alternativeNetwork(runner, wanted);
    if (!alt) return undefined;
    const native = runner.runtimes.includes("native") && !runner.runtimes.includes("docker");
    return { kind: "network", network: alt, runnerId: runner.runnerId, plainText: native
      ? `This machine can't enforce the '${wanted}' network limit, so the agent can't start under the default policy. You can let it run directly on this machine instead: it will have the same network access you do.`
      : `Runner ${runner.runnerId} doesn't support the '${wanted}' network profile. '${alt}' is available on it.` };
  }

  /** Only a near miss qualifies: every rejection of the candidate must be about the network profile. */
  private networkRemedy(candidates: { runnerId: string; eligible: boolean; rejections: string[] }[], runners: RunnerRegistration[], wanted: string): NetworkRemedy | undefined {
    for (const c of candidates) {
      if (c.eligible || !c.rejections.length || !c.rejections.every(r => /^network profile '.*' unsupported$/.test(r))) continue;
      const runner = runners.find(r => r.runnerId === c.runnerId && !r.declaredOnly && r.status === "ready");
      const remedy = runner && this.remedyFor(runner, wanted);
      if (remedy) return remedy;
    }
    return undefined;
  }

  /** Can the default network policy be enforced on a live runner right now? If not, say what consent would unblock it. */
  networkReadiness(): { profile: string; enforceable: boolean; remedy?: NetworkRemedy } {
    const profile = this.policy.defaultNetwork;
    const live = this.runners().filter(r => !r.declaredOnly && r.status === "ready");
    if (live.some(r => r.networkProfiles.includes(profile))) return { profile, enforceable: true };
    for (const runner of live) { const remedy = this.remedyFor(runner, profile); if (remedy) return { profile, enforceable: false, remedy }; }
    return { profile, enforceable: false };
  }
}
export { ComponentRegistry };
