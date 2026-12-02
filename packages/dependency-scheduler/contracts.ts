import type { ExecutionPlan, WorkPackage } from "../contracts/index.ts";

export type Dependency = WorkPackage["spec"]["dependencies"][number];

export function isContractGate(edge: Dependency) {
  return edge.condition === "contract.approved" || edge.kind === "approval" || edge.kind === "contract";
}

export function requiredContracts(plan: ExecutionPlan, edge: Dependency) {
  return edge.contract ? [edge.contract] : plan.solutionDesign.contracts;
}
