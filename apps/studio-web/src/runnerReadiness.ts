/**
 * Which runners can take work now. A declared pool member is planned capacity: configured, but no daemon is registered, so it
 * adds nothing to what is ready. A connected runner counts only while it is ready and its job channel works.
 */
export interface RunnerLike {
  runnerId: string; status: string; declaredOnly?: boolean; executionUnavailable?: string;
  capacity: { cpu: number; memoryGB: number }; reserved?: { cpu: number; memoryGB: number };
}

/** A live registration that the scheduler would dispatch to right now. */
export const dispatchable = (r: RunnerLike) => !r.declaredOnly && r.status === "ready" && !r.executionUnavailable;

export function runnerCounts(runners: RunnerLike[]) {
  const live = runners.filter(r => !r.declaredOnly);
  return {
    ready: runners.filter(dispatchable).length,
    connected: live.length,
    offline: live.filter(r => r.status === "offline").length,
    declared: runners.length - live.length,
    reservedCpu: live.reduce((a, r) => a + (r.reserved?.cpu ?? 0), 0),
    liveCpu: live.reduce((a, r) => a + r.capacity.cpu, 0),
  };
}

/** Why a compiled environment can or cannot run now on the runner its preview chose. */
export type PreviewReadiness = { ready: true } | { ready: false; reason: string };

export function previewReadiness(runnerId: string | undefined, runners: RunnerLike[] = []): PreviewReadiness {
  if (!runnerId || runnerId === "unbound") return { ready: false, reason: "No runner was chosen." };
  const r = runners.find(x => x.runnerId === runnerId);
  if (!r) return { ready: false, reason: `${runnerId} is not in the runner inventory.` };
  if (r.declaredOnly) return { ready: false, reason: `${runnerId} is a declared pool member: it is configured, but no runner is connected there yet.` };
  if (r.status !== "ready") return { ready: false, reason: `${runnerId} is ${r.status}.` };
  if (r.executionUnavailable) return { ready: false, reason: `${runnerId}: ${r.executionUnavailable}.` };
  return { ready: true };
}
