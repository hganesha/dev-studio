import type { CompiledEnvironment, HarnessId, Platform, Requirement, RepositoryProfile, RunnerRegistration, RuntimeKind, WorkPackage } from "../contracts/index.ts";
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
  revision?: number;
  environmentId?: string;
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
    const graph = resolveDependencies(requirements, this.registry, { platform: req.platform, approvals: req.approvals });
    const policy = evaluatePolicy(graph, this.policy, this.registry, { approvals: req.approvals });
    const base: CompiledEnvironment = { requirements, graph, policy, status: "blocked", blockedReasons: [], compiledAt: nowIso() };
    if (!policy.allowed) {
      base.blockedReasons = policy.decisions.filter((d) => d.effect !== "allow" && d.rule !== "inferred.requires-approval").map((d) => `${d.subject}: ${d.reason}`);
      return base;
    }
    const lockfiles = (req.profile?.facts ?? []).filter((f) => f.classification === "observed" && /lock|\.sum$/.test(f.source.path)).map((f) => digestOf({ path: f.source.path, commit: f.source.commitSha }));
    const verificationPlanRef = digestOf(graph.nodes.map((n) => this.registry.get(n.componentId)!.spec.verification));
    const runners = this.runners().filter(runner => !req.runnerId || runner.runnerId === req.runnerId);
    const id = req.environmentId ?? newId("ENV");
    const pin = (inventory: RunnerRegistration[]) => {
      const lock = this.registry.pin(graph, { applicationLockfileDigests: [...new Set(lockfiles)], verificationPlanRef, policyDecisionRef: policy.id });
      const logicalPlan = compileLogicalPlan({
        id, revision: req.revision ?? 1, requirements, graph, lock, registry: this.registry,
        repository: req.repositoryId, commit: req.commit, workPackage: req.workPackage, isolation, network,
      });
      const physicalPlan = bindRuntime({ logicalPlan, lock, graph, policy: this.policy, registry: this.registry, runnerInventory: inventory,
        requireLive: req.requireLive, imageIndex: this.images, preferRuntime: req.preferRuntime });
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
    return { ...base, lock, logicalPlan, physicalPlan, status: unbound && req.requireLive ? "blocked" : "compiled", blockedReasons: unbound ? ["no eligible runner satisfies the mandatory constraints (see candidate rejections)"] : [] };
  }
}
export { ComponentRegistry };
