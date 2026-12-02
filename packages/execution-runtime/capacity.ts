import type { WorkloadProfileId } from "../contracts/index.ts";

/** §21.1 initial workload profiles (calibrated through telemetry). */
export const WORKLOAD_PROFILES: Record<WorkloadProfileId, { cpu: number; memoryGB: number; diskGB: number; label: string }> = {
  "repository-analysis": { cpu: 2, memoryGB: 4, diskGB: 20, label: "Repository analysis" },
  "standard-implementation": { cpu: 4, memoryGB: 8, diskGB: 40, label: "Standard implementation" },
  "build-intensive": { cpu: 8, memoryGB: 16, diskGB: 60, label: "Build intensive" },
  "browser-testing": { cpu: 4, memoryGB: 12, diskGB: 40, label: "Browser testing" },
  "data-engineering": { cpu: 8, memoryGB: 32, diskGB: 100, label: "Data engineering" },
  "large-monorepo": { cpu: 16, memoryGB: 32, diskGB: 120, label: "Large monorepo" },
  gpu: { cpu: 8, memoryGB: 32, diskGB: 100, label: "GPU workload" },
  "apple-native": { cpu: 4, memoryGB: 8, diskGB: 60, label: "Apple native" },
};

/** §21.2 capacity estimator — illustrative CPU/memory bin packing. */
export function estimateCapacity(i: { concurrentAgents: number; cpuPerAgent: number; memoryPerAgentGB: number; vmCpu: number; vmMemoryGB: number; reservedPct: number }) {
  const usableCpu = i.vmCpu * (1 - i.reservedPct / 100);
  const usableMem = i.vmMemoryGB * (1 - i.reservedPct / 100);
  const byCpu = Math.floor(usableCpu / i.cpuPerAgent + 1e-9), byMem = Math.floor(usableMem / i.memoryPerAgentGB + 1e-9);
  const agentsPerVM = Math.max(0, Math.min(byCpu, byMem));
  const vmsRequired = agentsPerVM ? Math.ceil(i.concurrentAgents / agentsPerVM) : Infinity;
  const availableSlots = agentsPerVM * (Number.isFinite(vmsRequired) ? vmsRequired : 0);
  return {
    agentsPerVM, vmsRequired, availableSlots,
    slotUtilization: availableSlots ? Math.round((i.concurrentAgents / availableSlots) * 100) : 0,
    limitingResource: byCpu <= byMem ? "cpu" : "memory",
    usableCpu, usableMem,
  };
}
