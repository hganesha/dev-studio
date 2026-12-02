import type { EnvironmentState, WorkPackageState, ExecutionState } from "../contracts/index.ts";

/** §30.1 environment lifecycle (+ explicit failure edges for Hydrating/Leased/Ready). */
export const ENV_TRANSITIONS: Record<EnvironmentState, EnvironmentState[]> = {
  Requested: ["Resolving"],
  Resolving: ["Compiled", "Blocked"],
  Blocked: ["Resolving", "Released"],
  Compiled: ["Provisioning", "Released"],
  Provisioning: ["Hydrating", "Failed"],
  Hydrating: ["Verifying", "Failed"],
  Verifying: ["Ready", "Failed"],
  Ready: ["Leased", "Releasing"],
  Leased: ["Running", "Failed", "Releasing"],
  Running: ["Checkpointing", "Releasing", "Failed"],
  Checkpointing: ["Running", "Releasing", "Failed"],
  Releasing: ["Released"],
  Released: [],
  Failed: ["Releasing"],
};

const WP_FLOW: WorkPackageState[] = ["Planned", "Ready", "Provisioning", "Running", "Verifying", "IntegrationQueued", "Integrated", "Delivered"];
const WP_EXCEPTIONS: WorkPackageState[] = ["Blocked", "ApprovalRequired", "Interrupted", "RepairRequired", "Cancelled", "Failed"];

/** §30.2 work package lifecycle with exception states and recovery edges. */
export function wpTransitionAllowed(from: WorkPackageState, to: WorkPackageState): boolean {
  if (from === to || from === "Verifying" && to === "Delivered") return true;
  const fi = WP_FLOW.indexOf(from), ti = WP_FLOW.indexOf(to);
  if (fi >= 0 && ti === fi + 1) return true;
  if (WP_EXCEPTIONS.includes(to)) return from !== "Delivered" && from !== "Cancelled";
  if (WP_EXCEPTIONS.includes(from) && (to === "Ready" || to === "Provisioning")) return from !== "Cancelled";
  return false;
}

export const EXEC_TERMINAL: ExecutionState[] = ["Succeeded", "Failed", "Interrupted", "Cancelled"];

export class TransitionError extends Error {}
export function assertEnv(from: EnvironmentState | null, to: EnvironmentState) {
  if (from === null) { if (to !== "Requested") throw new TransitionError(`environment must start in Requested`); return; }
  if (!ENV_TRANSITIONS[from].includes(to)) throw new TransitionError(`illegal environment transition ${from} → ${to}`);
}
