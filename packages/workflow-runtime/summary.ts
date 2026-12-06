import type { AgentInteraction, DeliveryGroup, DeliveryRecord, ExecutionAttempt, Initiative, IntegrationBatch, WorkPackageState } from "../contracts/index.ts";
import { packageKey, type OperationalState } from "../persistence/store.ts";
import { EXEC_TERMINAL } from "./state-machines.ts";
import { ciAttention } from "../github-app/ci-model.ts"; // wave2-B1

/**
 * Server-derived view of one initiative: where it is, the single next action, and what needs a person.
 * The UI renders this directly instead of stitching plans, executions and batches together itself.
 */
export type Stage = "plan" | "run" | "review" | "deliver" | "done";

export interface NextAction { label: string; method: "POST"; endpoint: string; body: Record<string, unknown> }
export type AttentionKind = "start" | "plan-approval" | "blocked" | "failed" | "question" | "approval" | "review" | "conflict" | "integration-failed"
  | "ci-failed"; // wave2-B1: failing CI on the current head of a delivered draft
/**
 * One thing waiting on a person. `link` opens exactly what it is about: the plan revision, the step and attempt, the agent's
 * request, or the delivery. The ids in the link are repeated as fields so a view can act on them without parsing it.
 */
export interface AttentionItem {
  kind: AttentionKind; text: string; link: string; initiativeId: string; initiativeTitle: string; packageId?: string;
  planId?: string; planRevision?: number; executionId?: string; interactionId?: string; batchId?: string; groupId?: string;
}
/** `repository` is set only when the task spans more than one repository, so single-repository tasks stay uncluttered. */
export interface PackageSummary { id: string; title: string; state: WorkPackageState; label: string; attempts: number; repository?: string }

export interface InitiativeSummary {
  initiativeId: string;
  title: string;
  stage: Stage;
  /** One plain sentence describing the present moment. */
  headline: string;
  nextAction: NextAction | null;
  attention: AttentionItem[];
  progress: { total: number; done: number; running: number; waiting: number; needsYou: number };
  packages: PackageSummary[];
  planId?: string;
  delivery?: { outcome: string; detail: string; ref?: string };
  /** Packages this task's delivery put on a registry. */
  published?: { name: string; version: string; registry: string }[];
}

export interface SummaryDeps {
  state: OperationalState;
  readiness: (planId: string) => { packageId: string; ready: boolean }[];
  /** Live questions/approvals for an execution; only sessions that are still running have any. */
  interactions: (executionId: string) => AgentInteraction[];
}

/** Plain-language names for package states (the UI's technical-detail views keep the raw names). */
export const PACKAGE_LABEL: Record<WorkPackageState, string> = {
  Planned: "Waiting", Ready: "Ready", Provisioning: "Starting", Running: "Working", Verifying: "Checking", IntegrationQueued: "Ready to review",
  Integrated: "Merged", Delivered: "Delivered", Blocked: "Blocked", ApprovalRequired: "Needs your OK", Interrupted: "Interrupted",
  RepairRequired: "Needs repair", Cancelled: "Cancelled", Failed: "Failed",
};
const IN_FLIGHT: WorkPackageState[] = ["Provisioning", "Running", "Verifying"];
const FINISHED: WorkPackageState[] = ["IntegrationQueued", "Integrated", "Delivered"];
const STUCK: WorkPackageState[] = ["Blocked", "ApprovalRequired", "Interrupted", "RepairRequired", "Failed"];

/** Fields of an attention item that pin it to one plan revision, step, attempt, request or delivery. */
type Pin = Pick<AttentionItem, "packageId" | "planId" | "planRevision" | "executionId" | "interactionId" | "batchId" | "groupId">;
const QUERY: [keyof Pin, string][] = [["planId", "plan"], ["planRevision", "revision"], ["packageId", "pkg"], ["executionId", "ex"],
  ["interactionId", "interaction"], ["groupId", "group"], ["batchId", "batch"]];
const link = (ini: Initiative, tab?: string, pin: Pin = {}) => {
  const query = new URLSearchParams(QUERY.flatMap(([field, key]) => pin[field] !== undefined ? [[key, String(pin[field])]] : []));
  return `#/work/${ini.id}${tab ? `/${tab}` : ""}${query.size ? `?${query}` : ""}`;
};

export function summarizeInitiative(ini: Initiative, deps: SummaryDeps): InitiativeSummary {
  const { state } = deps;
  const base = { initiativeId: ini.id, title: ini.title };
  const item = (kind: AttentionKind, text: string, tab?: string, pin: Pin = {}): AttentionItem => ({ kind, text, link: link(ini, tab, pin),
    initiativeId: ini.id, initiativeTitle: ini.title, ...Object.fromEntries(Object.entries(pin).filter(([, v]) => v !== undefined)) });
  const plan = ini.planId ? state.plans[ini.planId] : undefined;

  if (ini.status === "cancelled") {
    return { ...base, stage: "done", headline: "This task was cancelled.", nextAction: null, attention: [], progress: { total: 0, done: 0, running: 0, waiting: 0, needsYou: 0 }, packages: [], planId: plan?.id };
  }
  if (!plan) {
    const nextAction: NextAction = { label: "Make a plan", method: "POST", endpoint: `/api/initiatives/${ini.id}/plan`, body: {} };
    return { ...base, stage: "plan", headline: "Ready to be broken into steps.", nextAction, attention: [item("start", "Needs a plan before work can start")],
      progress: { total: 0, done: 0, running: 0, waiting: 0, needsYou: 0 }, packages: [] };
  }

  const stateOf = (id: string): WorkPackageState => state.packageStates[packageKey(plan.id, id)]?.state ?? "Planned";
  const executions = Object.values(state.executions).filter((e) => e.planId === plan.id);
  const attemptsOf = (id: string) => executions.filter((e) => e.workPackageId === id);
  const spansRepositories = new Set(plan.packages.flatMap((w) => (w.spec.repositories ?? []).map((r) => r.id))).size > 1;
  const packages: PackageSummary[] = plan.packages.map((w) => {
    const st = stateOf(w.metadata.id);
    // a step that changes several repositories together names all of them
    const repository = spansRepositories ? (w.spec.repositories ?? []).map((r) => state.repositories[r.id]?.name).filter(Boolean).join(" + ") || undefined : undefined;
    return { id: w.metadata.id, title: w.spec.title, state: st, label: PACKAGE_LABEL[st], attempts: attemptsOf(w.metadata.id).length, ...(repository && { repository }) };
  });
  const count = (states: WorkPackageState[]) => packages.filter((p) => states.includes(p.state)).length;
  const progress = {
    total: packages.length, done: count(FINISHED), running: count(IN_FLIGHT),
    waiting: count(["Planned", "Ready"]), needsYou: count(STUCK),
  };
  const batches = Object.values(state.batches).filter((b) => b.initiativeId === ini.id);
  const groups = Object.values(state.deliveryGroups ?? {}).filter((g) => g.initiativeId === ini.id)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const latestDelivery = Object.values(state.deliveries)
    .filter((d) => d.outcome !== "rolled-back" && d.batchId && batches.some((b) => b.id === d.batchId)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const delivery = latestDelivery ? { outcome: latestDelivery.outcome, detail: latestDelivery.detail, ref: latestDelivery.ref } : undefined;
  const published = Object.values(state.deliveries).filter(d => d.package?.state === "published" && d.outcome === "created" && d.batchId && batches.some(b => b.id === d.batchId))
    .map(d => ({ name: d.package!.name, version: d.package!.version, registry: d.package!.registry }));
  const out = (stage: Stage, headline: string, nextAction: NextAction | null, attention: AttentionItem[]): InitiativeSummary =>
    ({ ...base, stage, headline, nextAction, attention, progress, packages, planId: plan.id, delivery, ...(published.length && { published }) });

  if (!plan.approved) {
    return out("plan", `${packages.length} step${packages.length === 1 ? "" : "s"} planned. Nothing runs until you approve.`,
      { label: "Approve and start", method: "POST", endpoint: `/api/plans/${plan.id}/approve`, body: {} },
      [item("plan-approval", "Plan is waiting for your approval", "plan", { planId: plan.id, planRevision: plan.revision })]);
  }

  // A group that has delivered every batch but is still opening pull requests or publishing packages is not finished: it can
  // still be undone. So the task is only "Delivered" once no delivery is in motion (see deliveryView for the Deliver tab).
  // wave2-B1: a delivered draft whose current head fails CI needs a person, even when the task itself is finished
  const ciItems = ciAttention(state, ini.id).map((c) => item("ci-failed", c.text, "deliver", { batchId: c.batchId }));
  if (!deliveryInMotion(batches, groups) && (ini.status === "delivered" || packages.every((p) => p.state === "Delivered"))) {
    return out("done", "Delivered.", null, ciItems);
  }

  const attention: AttentionItem[] = [...ciItems];

  // live questions and approvals from running agents come first: the agent is waiting on a person
  for (const ex of executions.filter((e) => !EXEC_TERMINAL.includes(e.state))) {
    for (const i of deps.interactions(ex.executionId)) {
      const pin = { packageId: ex.workPackageId, executionId: ex.executionId, interactionId: i.id };
      attention.push(i.kind === "question"
        ? item("question", `${ex.workPackageId} is asking you a question`, "run", pin)
        : item("approval", `${ex.workPackageId} wants permission${i.reason ? `: ${i.reason}` : ""}`, "run", pin));
    }
  }

  let retry: NextAction | null = null;
  for (const p of packages.filter((x) => STUCK.includes(x.state))) {
    const wp = plan.packages.find((w) => w.metadata.id === p.id)!;
    const last = attemptsOf(p.id).sort((a, b) => b.attempt - a.attempt)[0] as ExecutionAttempt | undefined;
    const remedy = last?.blocked?.remedy;
    const canRetry = p.attempts < wp.spec.execution.maxAttempts && !!last && EXEC_TERMINAL.includes(last.state);
    const pin = { packageId: p.id, executionId: last?.executionId };
    if (remedy && p.state !== "ApprovalRequired") {
      attention.push(item("blocked", `${p.title}: ${remedy.plainText}`, "run", pin));
      retry ??= { label: `Allow ${remedy.network} access and continue`, method: "POST", endpoint: `/api/packages/${p.id}/dispatch`,
        body: { planId: plan.id, network: remedy.network, runnerId: remedy.runnerId } };
    } else if (p.state === "ApprovalRequired") {
      attention.push(item("blocked", `${p.title} needs your OK before it can start${last?.blocked?.reasons.length ? ` (${last.blocked.reasons[0]})` : ""}`, "run", pin));
    } else if (p.state === "Blocked") {
      attention.push(item("blocked", `${p.title} is blocked${last?.blocked?.reasons.length ? `: ${last.blocked.reasons[0]}` : ""}`, "run", pin));
    } else {
      attention.push(item("failed", `${p.title} ${p.state === "Failed" ? "failed" : "stopped"}${last?.error ? `: ${last.error.split("\n")[0].slice(0, 160)}` : ""}${canRetry ? "" : " (no attempts left)"}`, "run", pin));
      if (canRetry) retry ??= { label: "Try again", method: "POST", endpoint: `/api/packages/${p.id}/dispatch`, body: { planId: plan.id } };
    }
  }

  const inFlight = progress.running > 0 || executions.some((e) => !EXEC_TERMINAL.includes(e.state));
  const ready = deps.readiness(plan.id).filter((r) => r.ready && ["Planned", "Ready"].includes(stateOf(r.packageId)));
  const queued = packages.filter((p) => p.state === "IntegrationQueued");
  // Several repositories are delivered as one group: all of them, or none. The newest group decides what is said.
  const groupOf = (b: { groupId?: string }) => groups.find((g) => g.id === b.groupId);
  const delivering = groups.find((g) => g.state === "preparing" || g.state === "publishing");
  const unfinished = !delivering && groups[0] && ["failed", "rolled-back", "partial"].includes(groups[0].state) ? groups[0] : undefined;
  const openBatch = batches.find((b) => (b.state === "queued" || b.state === "integrating" || b.state === "validated") &&
    !(groupOf(b) && !["preparing", "publishing"].includes(groupOf(b)!.state))); // a batch of a stopped group is waiting for a retry, not in progress
  const badBatch = batches.filter((b) => (b.state === "conflict" || b.state === "failed") && !groupOf(b)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];

  if (badBatch && !openBatch) {
    attention.push(item(badBatch.state === "conflict" ? "conflict" : "integration-failed",
      badBatch.state === "conflict" ? "Changes from different steps conflict with each other" : `Delivery did not finish: ${badBatch.steps.filter((s) => !s.ok).slice(-1)[0]?.detail ?? "see details"}`, "deliver", { batchId: badBatch.id }));
  }
  if (unfinished) {
    attention.push(item("integration-failed", unfinished.state === "partial"
      ? `Part of the delivery is still in place. ${unfinished.detail}`
      : `Nothing was delivered. ${unfinished.detail}`, "deliver", { groupId: unfinished.id }));
  }

  if (inFlight || openBatch || delivering) {
    const stage: Stage = (openBatch || delivering) && !inFlight ? "deliver" : "run";
    const headline = delivering ? `Delivering to ${delivering.batchIds.length} repositories together.`
      : stage === "deliver" ? "Bringing the changes together." : `${progress.running || 1} step${progress.running > 1 ? "s" : ""} in progress.`;
    return out(stage, headline, retry, attention);
  }

  // Nothing is running or startable and something is waiting for review: deliver it. Steps that depend on
  // delivered work (condition "integrated") only become startable afterwards, so a partial set is deliverable too.
  if (queued.length && !ready.length && !attention.some((a) => a.kind === "failed" || a.kind === "blocked")) {
    const all = queued.length + count(["Integrated", "Delivered", "Cancelled"]) === packages.length;
    // one step to review opens its accepted attempt; several open the Review tab with each step listed
    const accepted = queued.length === 1 ? attemptsOf(queued[0].id).filter((e) => e.state === "Succeeded").sort((a, b) => b.attempt - a.attempt)[0] : undefined;
    attention.push(item("review", `${queued.length} step${queued.length === 1 ? "" : "s"} finished and ready for your review`, "review",
      accepted ? { packageId: queued[0].id, executionId: accepted.executionId } : {}));
    const headline = unfinished ? (unfinished.state === "partial" ? "The last delivery only partly went through. See what is left to clean up."
        : "The last delivery did not go through. Nothing was delivered.")
      : all ? "All steps are finished. Review the changes, then deliver them." : "Some steps are finished. Review and deliver them so the remaining steps can start.";
    // a delivery that did not go through keeps the person on the Deliver stage, where the reason is shown
    return out(unfinished ? "deliver" : "review", headline,
      { label: unfinished ? "Try delivering again" : "Deliver changes", method: "POST", endpoint: "/api/integration/enqueue", body: { initiativeId: ini.id } }, attention);
  }

  if (ready.length && !retry) {
    return out("run", `${ready.length} step${ready.length === 1 ? " is" : "s are"} ready to start.`,
      { label: "Start work", method: "POST", endpoint: `/api/plans/${plan.id}/dispatch-ready`, body: {} }, attention);
  }
  if (retry) return out("run", "Some steps need attention before work can continue.", retry, attention);
  return out("run", progress.waiting ? "Waiting on earlier steps to finish." : "Working.", null, attention);
}

/** A batch is combining, or a group is checking or delivering. A batch of a stopped group waits for a retry, so it is not in motion. */
function deliveryInMotion(batches: IntegrationBatch[], groups: DeliveryGroup[]) {
  const stopped = (b: IntegrationBatch) => groups.some((g) => g.id === b.groupId && g.state !== "preparing" && g.state !== "publishing");
  return groups.some((g) => g.state === "preparing" || g.state === "publishing") || batches.some((b) => b.state === "integrating" && !stopped(b));
}

export interface DeliveryBatchView extends Pick<IntegrationBatch, "id" | "state" | "steps" | "createdAt" | "groupId" | "pendingDelivery" | "validatedHead"> { repository: string }
/**
 * Everything the Deliver tab shows, read from one snapshot of the store: the task's summary, its newest delivery group with the
 * state of each repository, the batches outside that group, and where the changes went. Because it is one read, the page
 * never says "Delivered" beside a batch that is still combining, as it could when these came from separate polls.
 */
export interface DeliveryView {
  summary: InitiativeSummary;
  group?: Pick<DeliveryGroup, "id" | "initiativeId" | "state" | "detail" | "updatedAt"> & { batches: DeliveryBatchView[] };
  /** Batches that are not part of the newest group, newest first. */
  batches: DeliveryBatchView[];
  deliveries: DeliveryRecord[];
}

export function deliveryView(ini: Initiative, deps: SummaryDeps & { repositoryName: (batch: IntegrationBatch) => string }): DeliveryView {
  const { state } = deps;
  const summary = summarizeInitiative(ini, deps);
  const view = (b: IntegrationBatch): DeliveryBatchView =>
    ({ id: b.id, state: b.state, steps: b.steps, createdAt: b.createdAt, groupId: b.groupId, repository: deps.repositoryName(b),
      ...(b.pendingDelivery && { pendingDelivery: b.pendingDelivery }), ...(b.validatedHead && { validatedHead: b.validatedHead }) });
  const mine = Object.values(state.batches).filter((b) => b.initiativeId === ini.id).reverse();
  const newest = Object.values(state.deliveryGroups ?? {}).filter((g) => g.initiativeId === ini.id).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const group = newest && { id: newest.id, initiativeId: newest.initiativeId, state: newest.state, detail: newest.detail, updatedAt: newest.updatedAt,
    batches: newest.batchIds.flatMap((id) => state.batches[id] ? [view(state.batches[id])] : []) };
  const ids = new Set(mine.map((b) => b.id));
  return {
    summary, ...(group && { group }),
    batches: mine.filter((b) => !newest?.batchIds.includes(b.id)).map(view),
    deliveries: Object.values(state.deliveries).filter((d) => d.batchId && ids.has(d.batchId)).reverse(),
  };
}

export function summarizeAll(deps: SummaryDeps): InitiativeSummary[] {
  return Object.values(deps.state.initiatives).reverse().map((i) => summarizeInitiative(i, deps));
}

/** Cross-initiative inbox: everything that is waiting on a person, newest initiatives first. */
export function attentionList(deps: SummaryDeps): AttentionItem[] {
  const order: AttentionKind[] = ["question", "approval", "blocked", "failed", "conflict", "integration-failed", "ci-failed", "plan-approval", "review", "start"];
  // a finished task appears only for what still needs a person after delivery (wave2-B1: failing CI on its draft)
  return summarizeAll(deps).filter((s) => s.stage !== "done" || s.attention.length).flatMap((s) => s.attention)
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}
