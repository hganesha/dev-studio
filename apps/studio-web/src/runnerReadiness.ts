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

// ── wave2-B5: one eligibility word for a runner, a named environment and an environment preview ──
// Each word is decided from what the scheduler itself checks: the runner's status and heartbeat, whether its job channel works,
// whether it is only declared, what active leases hold, and the reasons the runtime planner gave for each candidate.
export type Eligibility = "can-run" | "waiting-capacity" | "runner-offline" | "needs-setup";
export const ELIGIBILITY_LABEL: Record<Eligibility, string> = {
  "can-run": "Can run now", "waiting-capacity": "Waiting for capacity", "runner-offline": "Configured, runner offline", "needs-setup": "Needs setup",
};
export interface EligibilityVerdict { state: Eligibility; reason: string; runnerId?: string; /** for Needs setup: how many things are missing */ missing?: number }
/** Best first: a place that can run now beats one waiting for capacity, which beats one whose runner is offline. */
const RANK: Eligibility[] = ["can-run", "waiting-capacity", "runner-offline", "needs-setup"];
const better = (a: EligibilityVerdict, b: EligibilityVerdict) => {
  const d = RANK.indexOf(a.state) - RANK.indexOf(b.state);
  return d < 0 || d === 0 && (a.missing ?? 0) <= (b.missing ?? 0) ? a : b;
};

export interface RunnerDetail extends RunnerLike {
  poolId?: string; runtimes?: string[]; jobTransport?: string;
  integrationProbes?: Record<string, { ok: boolean } | undefined>;
}
type Workload = { cpu: number; memoryGB: number };
const fmt = (n: number) => String(Math.round(n * 100) / 100);

/** Why a runner is not there to take work, or undefined when it is. With the job-channel check below, this mirrors `dispatchable`. */
function away(r: RunnerDetail): string | undefined {
  if (r.declaredOnly) return `Declared in the pool${r.poolId ? ` ${r.poolId}` : ""}, but no runner daemon has connected there yet.`;
  if (r.status === "offline") return "It has stopped sending heartbeats.";
  if (r.status === "draining") return "It is draining: it finishes its current work and takes no more.";
  // a daemon on the job transport whose channel went quiet is offline; one that never offered the transport needs a newer daemon
  if (r.executionUnavailable && r.jobTransport === "pull-v1") return "Its job channel has been quiet for more than 45 seconds.";
  return undefined;
}
const OLD_DAEMON = "Its daemon does not take jobs from Studio. Restart it with the current runner command.";

/**
 * One runner. `smallest` is the smallest workload profile the planner sizes environments from (GET /runners `profiles`): when active
 * leases leave less than that free, nothing more fits until a lease ends, which is "Waiting for capacity".
 */
export function runnerEligibility(r: RunnerDetail, smallest?: Workload): EligibilityVerdict {
  const at = { runnerId: r.runnerId };
  const gone = away(r);
  if (gone) return { state: "runner-offline", reason: gone, ...at };
  if (r.executionUnavailable) return { state: "needs-setup", reason: OLD_DAEMON, ...at };
  const probes = Object.values(r.integrationProbes ?? {}).filter(Boolean) as { ok: boolean }[];
  if (probes.length && !probes.some(p => p.ok)) return { state: "needs-setup", reason: "No coding agent passed its check on this runner.", ...at };
  if (r.status === "busy") return { state: "waiting-capacity", reason: "It reports itself busy.", ...at };
  const left = { cpu: r.capacity.cpu - (r.reserved?.cpu ?? 0), memoryGB: r.capacity.memoryGB - (r.reserved?.memoryGB ?? 0) };
  if (smallest && (r.reserved?.cpu || r.reserved?.memoryGB) && (left.cpu < smallest.cpu || left.memoryGB < smallest.memoryGB)) {
    return { state: "waiting-capacity", reason: `Active leases hold ${fmt(r.reserved?.cpu ?? 0)} of ${fmt(r.capacity.cpu)} vCPU and ${fmt(r.reserved?.memoryGB ?? 0)} of ${fmt(r.capacity.memoryGB)} GB. The next run starts when one ends.`, ...at };
  }
  return { state: "can-run", reason: `${fmt(left.cpu)} vCPU and ${fmt(left.memoryGB)} GB free.`, ...at };
}

export const smallestWorkload = (profiles?: Record<string, Workload>): Workload | undefined => {
  const all = Object.values(profiles ?? {});
  return all.length ? { cpu: Math.min(...all.map(p => p.cpu)), memoryGB: Math.min(...all.map(p => p.memoryGB)) } : undefined;
};

/**
 * A named environment (Settings → Environments). It covers the runners the engine would place in it (`environmentFor`): `remote`
 * covers runner daemons, `native` and `docker` cover this machine's runners of that runtime; a pool narrows either.
 */
export function environmentEligibility(env: { runtime: string; pool?: string }, runners: (RunnerDetail & { local?: boolean })[], smallest?: Workload): EligibilityVerdict {
  const covered = runners.filter(r => (env.runtime === "remote" ? !r.local : !!r.local && !!r.runtimes?.includes(env.runtime)) && (!env.pool || r.poolId === env.pool));
  if (!covered.length) {
    return { state: "needs-setup", reason: env.runtime === "remote"
      ? `No runner daemon${env.pool ? ` in the pool ${env.pool}` : ""} is registered or declared. Connect one from Runner Center.`
      : `This machine has no ${env.runtime} runner${env.pool ? ` in the pool ${env.pool}` : ""}.` };
  }
  return covered.map(r => runnerEligibility(r, smallest)).reduce(better);
}

/** Rejections about liveness rather than fit: the inventory decides those, freshly. */
const LIVENESS = /^runner status |^declared pool member|^runner job channel/;
const CAPACITY = /^insufficient capacity: .*< ([\d.]+) vCPU \/ ([\d.]+) GB/;
type Compiled = { status: string; blockedReasons?: string[]; physicalPlan?: { candidates: { runnerId: string; runtime: string; rejections: string[] }[] } };

/**
 * An environment preview (Environment Center): each candidate the runtime planner considered, judged the way dispatch judges it.
 * Dispatch compiles with `requireLive`, which adds the declared-member and job-channel rejections a preview leaves out; the
 * inventory supplies those here.
 */
export function previewEligibility(compiled: Compiled | undefined | null, runners: RunnerDetail[]): EligibilityVerdict {
  if (!compiled?.physicalPlan || compiled.status !== "compiled") {
    return { state: "needs-setup", reason: compiled?.blockedReasons?.[0] ?? "This environment can't be built as configured." };
  }
  const verdicts = compiled.physicalPlan.candidates.map((c): EligibilityVerdict => {
    const at = { runnerId: c.runnerId };
    const r = runners.find(x => x.runnerId === c.runnerId);
    const fit = c.rejections.filter(x => !LIVENESS.test(x) && !CAPACITY.test(x));
    if (fit.length) return { state: "needs-setup", reason: `${c.runnerId}: ${fit.join("; ")}.`, missing: fit.length, ...at };
    if (!r) return { state: "runner-offline", reason: `${c.runnerId} is no longer in the runner inventory.`, ...at };
    const gone = away(r);
    if (gone) return { state: "runner-offline", reason: `${c.runnerId}: ${gone}`, ...at };
    if (r.executionUnavailable) return { state: "needs-setup", reason: `${c.runnerId}: ${OLD_DAEMON}`, missing: 1, ...at };
    const short = c.rejections.map(x => CAPACITY.exec(x)).find(Boolean);
    if (short) {
      const [cpu, memoryGB] = [Number(short[1]), Number(short[2])];
      // waiting only helps when the runner is big enough once its leases end
      if (r.capacity.cpu < cpu || r.capacity.memoryGB < memoryGB) {
        return { state: "needs-setup", reason: `${c.runnerId} has ${fmt(r.capacity.cpu)} vCPU and ${fmt(r.capacity.memoryGB)} GB in all; this needs ${fmt(cpu)} vCPU and ${fmt(memoryGB)} GB.`, missing: 1, ...at };
      }
      return { state: "waiting-capacity", reason: `${c.runnerId} fits it once a run ends: active leases hold ${fmt(r.reserved?.cpu ?? 0)} vCPU and ${fmt(r.reserved?.memoryGB ?? 0)} GB.`, ...at };
    }
    if (r.status === "busy") return { state: "waiting-capacity", reason: `${c.runnerId} reports itself busy.`, ...at };
    return { state: "can-run", reason: `It would run on ${c.runnerId} (${c.runtime}).`, ...at };
  });
  return verdicts.length ? verdicts.reduce(better) : { state: "needs-setup", reason: "No runner is registered or declared yet." };
}
