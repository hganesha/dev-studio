import type { AgentContextBundle, ExecutionPlan, RepositoryProfile, WorkPackage, ExecutionAttempt } from "../contracts/index.ts";
import type { ArtifactStore } from "../artifact-store/cas.ts";
import { matchesAny } from "../common/glob.ts";

/** Context compiler (§28): the minimum sufficient, versioned engineering context for one work package. */
export function compileContext(a: { wp: WorkPackage; plan: ExecutionPlan; layout?: AgentContextBundle["workspaceLayout"]; profile?: RepositoryProfile; snapshotRef: string; commit?: string; artifacts: ArtifactStore; policyRef: string; checkpointRef?: string; steering?: string[]; dependencyInputs?: ExecutionAttempt["dependencyInputs"] }): { bundle: AgentContextBundle; ref: string } {
  const arch = a.artifacts.putJson({ summary: a.profile?.summary, modules: a.profile?.modules, languages: a.profile?.languages, frameworks: a.profile?.frameworks, services: a.profile?.services });
  const decisions = a.artifacts.putJson(a.plan.solutionDesign.decisions);
  const contracts = (a.plan.solutionDesign.contracts ?? []).filter((c) => !a.wp.spec.scope.writable.some((w) => matchesAny(c.replace("/**", "/x"), [w])));
  const knowledge = a.wp.spec.repositoryKnowledge;
  const bundle: AgentContextBundle = {
    workPackage: a.wp,
    repositorySnapshot: a.snapshotRef,
    architectureRefs: [arch.uri],
    repositoryKnowledge: knowledge?.commitSha === a.commit ? knowledge : undefined,
    contractRefs: contracts,
    decisionRefs: [decisions.uri],
    dependencyInputs: a.dependencyInputs,
    ...(a.layout?.length && { workspaceLayout: a.layout }),
    dependencyArtifactRefs: [...new Set(a.dependencyInputs?.flatMap(d => d.evidenceRef ?? []) ?? [])],
    codingStandards: a.profile?.agentInstructions ?? [],
    acceptanceCriteria: a.wp.spec.acceptance,
    allowedCapabilities: a.wp.spec.output === "report" ? ["repository.search", "repository.get_symbol", "package.get_spec", "artifact.publish"] : ["repository.search", "repository.get_symbol", "contract.get_schema", "contract.validate", "package.get_spec", "package.report_blocker", "environment.inspect", "environment.expand", "artifact.publish", "testing.get_results", "decision.record"],
    executionPolicyRef: a.policyRef,
    priorCheckpointRef: a.checkpointRef,
    steering: a.steering,
  };
  return { bundle, ref: a.artifacts.putJson(bundle).uri };
}
