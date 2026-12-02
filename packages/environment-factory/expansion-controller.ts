import type { EnvironmentExpansionRequest, EnvironmentRecord, Requirement } from "../contracts/index.ts";
import { run } from "../common/fsutil.ts";
import type { EnvironmentFactory, EnvironmentRequest } from "./index.ts";

export interface ExpansionOutcome {
  decision: "applied" | "recompiled" | "denied" | "approval-required";
  steps: { step: string; ok: boolean; detail: string }[];
  componentId?: string;
  newRevision?: number;
  compiled?: ReturnType<EnvironmentFactory["compile"]>;
}

/** Dynamic environment expansion (§16): resolve → policy → compatibility → revise or recompile. */
export async function expandEnvironment(factory: EnvironmentFactory, record: EnvironmentRecord, req: EnvironmentExpansionRequest, baseRequest: EnvironmentRequest): Promise<ExpansionOutcome> {
  const steps: ExpansionOutcome["steps"] = [];
  const cap = factory.registry.alias(req.requirement.preferredComponent ? (factory.registry.aliases[req.requirement.preferredComponent] ?? req.requirement.capability) : req.requirement.capability);
  const platform = record.compiled.graph.platform;
  const providers = factory.registry.providersOf(cap, platform);
  const preferred = providers.find((p) => p.metadata.id.includes(req.requirement.preferredComponent ?? "\u0000")) ?? providers[0];
  if (!preferred) { steps.push({ step: "resolve", ok: false, detail: `no certified component provides ${cap} on ${platform.os}-${platform.architecture}` }); return { decision: "denied", steps }; }
  steps.push({ step: "resolve", ok: true, detail: `${cap} → ${preferred.metadata.id} (${preferred.metadata.lifecycle})` });

  const extra: Requirement[] = [...(baseRequest.extra ?? []), { capability: cap, versionConstraint: req.requirement.versionConstraint, classification: "approved", requiredFor: "test", source: { kind: "expansion", ref: req.executionId, path: req.requirement.evidenceRef } }];
  const compiled = factory.compile({ ...baseRequest, platform, preferRuntime: record.compiled.physicalPlan?.runtime, extra, revision: record.revision + 1, environmentId: record.environmentId });
  if (!compiled.policy.allowed) {
    const needsApproval = compiled.policy.decisions.some((d) => d.effect === "require-approval" && d.rule !== "inferred.requires-approval");
    steps.push({ step: "policy", ok: false, detail: compiled.blockedReasons.join("; ") });
    return { decision: needsApproval ? "approval-required" : "denied", steps, componentId: preferred.metadata.id };
  }
  steps.push({ step: "policy", ok: true, detail: `policy ${compiled.policy.id} permits ${preferred.metadata.id}` });

  const current = record.compiled.physicalPlan;
  let compatible = false;
  if (current?.runtime === "native") {
    const probe = preferred.spec.bindings.native?.probe;
    compatible = compiled.status === "compiled" && compiled.physicalPlan?.runtime === current.runtime && compiled.physicalPlan?.runnerId === current.runnerId && !!probe && (await run("bash", ["-lc", probe], { timeoutMs: 8000 })).code === 0;
    steps.push({ step: "compatibility", ok: compatible, detail: compatible ? `already present on native runner — applying revision in place` : `not installed on native runner — checkpoint + rebind required` });
  } else {
    steps.push({ step: "compatibility", ok: false, detail: "immutable image — replacement environment must be compiled (checkpoint → provision → hydrate)" });
  }
  steps.push({ step: "revision", ok: true, detail: `environment revision ${record.revision} → ${record.revision + 1} (lock ${compiled.lock?.environmentDigest.slice(7, 19)})` });
  return { decision: compatible ? "applied" : "recompiled", steps, componentId: preferred.metadata.id, newRevision: record.revision + 1, compiled };
}
