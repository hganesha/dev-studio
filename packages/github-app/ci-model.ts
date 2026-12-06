import type { DeliveryRecord, GitHubCheckEntry, GitHubCiRecord, GitHubPullRequestRecord, GitHubReviewEntry, GitHubWebhookFacts } from "../contracts/index.ts";
import type { OperationalState } from "../persistence/store.ts";

/**
 * wave2-B1: CI and review state by repository and exact head (docs/github-integration-plan.md §4, Phase 3). Pure functions over
 * the operational state, shared by the webhook worker, the poller, the Deliver timeline and the attention list.
 *
 * Webhooks and polling both turn what GitHub says into the same entries and merge them with the same rules, so the order things
 * arrive in never matters and polling alone reaches the state webhooks would: an entry is replaced only by one that describes a
 * later moment (a later attempt, then a later GitHub timestamp, then a later phase of the same moment).
 */

export const DELIVERY_PREFIX = "devstudio/delivery/";
const SHA = /^[0-9a-f]{40}$/;
export const isSha = (value: unknown): value is string => typeof value === "string" && SHA.test(value);
export const ciId = (host: string, githubRepositoryId: number, headSha: string) => `${host}:${githubRepositoryId}:${headSha}`;
export const pullId = (host: string, githubRepositoryId: number, number: number) => `${host}:${githubRepositoryId}:${number}`;

const PHASE: Record<GitHubCheckEntry["state"], number> = {
  queued: 0, waiting: 1, running: 2, passed: 3, failed: 3, cancelled: 3, skipped: 3, neutral: 3, "timed-out": 3, "action-required": 3, stale: 3,
};
const FAILING = new Set<GitHubCheckEntry["state"]>(["failed", "timed-out"]);
const ACTION = new Set<GitHubCheckEntry["state"]>(["action-required", "waiting"]);
const PENDING = new Set<GitHubCheckEntry["state"]>(["queued", "running"]);

/** True when `next` describes a later moment than `prior`. */
export function later(next: Pick<GitHubCheckEntry, "kind" | "attempt" | "describedAt" | "state" | "id">, prior: Pick<GitHubCheckEntry, "kind" | "attempt" | "describedAt" | "state" | "id">) {
  if ((next.attempt ?? 0) !== (prior.attempt ?? 0)) return (next.attempt ?? 0) > (prior.attempt ?? 0);
  if (next.describedAt !== prior.describedAt) return next.describedAt > prior.describedAt;
  // a commit status is a new object each time it is set: the newer one (higher ID) wins, whatever its state
  if (next.kind === "status" && prior.kind === "status" && next.id && prior.id) return next.id > prior.id;
  if (PHASE[next.state] !== PHASE[prior.state]) return PHASE[next.state] > PHASE[prior.state];
  return (next.id ?? 0) > (prior.id ?? 0);
}

// ───────── GitHub's words to Studio's ─────────

const iso = (value: unknown, fallback = "1970-01-01T00:00:00.000Z") => {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : fallback;
};
const text = (value: unknown, max = 200) => typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
const num = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const https = (value: unknown) => typeof value === "string" && /^https:\/\/[^\s]{1,500}$/.test(value) ? value : undefined;

function runState(status: unknown, conclusion: unknown): GitHubCheckEntry["state"] {
  if (status !== "completed") return status === "in_progress" ? "running" : status === "waiting" ? "waiting" : status === "action_required" ? "action-required" : "queued";
  switch (conclusion) {
    case "success": return "passed";
    case "failure": case "startup_failure": return "failed";
    case "cancelled": return "cancelled";
    case "skipped": return "skipped";
    case "neutral": return "neutral";
    case "timed_out": return "timed-out";
    case "action_required": return "action-required";
    case "stale": return "stale";
    default: return "neutral";
  }
}

type Redact = (text: string) => string;

/** A check run, from a `check_run` webhook or the check-runs list (the same object either way). */
export function checkRunEntry(run: any, redactText: Redact): GitHubCheckEntry | undefined {
  const id = num(run?.id);
  const name = text(run?.name);
  if (!id || !name) return undefined;
  // free text is redacted whole, then bounded (redactText cuts it)
  const summary = [text(run.output?.title, 65536), text(run.output?.summary, 65536)].filter(Boolean).join(": ");
  const suiteId = num(run.check_suite?.id);
  return { key: `check:${id}`, kind: "check-run", name, producer: text(run.app?.slug, 100) ?? "unknown", state: runState(run.status, run.conclusion), id,
    ...(suiteId && { suiteId }), describedAt: iso(run.completed_at ?? run.started_at), ...(https(run.html_url) && { url: https(run.html_url) }),
    ...(summary && { excerpt: redactText(summary) }) };
}

/** A check suite: shown only while a suite has no runs yet ("checks requested"). */
export function checkSuiteEntry(suite: any): GitHubCheckEntry | undefined {
  const id = num(suite?.id);
  if (!id) return undefined;
  return { key: `suite:${id}`, kind: "check-suite", name: text(suite.app?.name) ?? text(suite.app?.slug) ?? "checks", producer: text(suite.app?.slug, 100) ?? "unknown",
    state: runState(suite.status, suite.conclusion), id, describedAt: iso(suite.updated_at ?? suite.created_at) };
}

/** A commit status, from a `status` webhook or the statuses list. One context's newest status wins. */
export function statusEntry(status: any, redactText: Redact): GitHubCheckEntry | undefined {
  const context = text(status?.context);
  if (!context) return undefined;
  const state = status.state === "success" ? "passed" : status.state === "failure" || status.state === "error" ? "failed" : "running";
  const description = text(status.description, 65536);
  return { key: `status:${context}`, kind: "status", name: context, producer: "status", state, id: num(status.id),
    describedAt: iso(status.updated_at ?? status.created_at), ...(https(status.target_url) && { url: https(status.target_url) }),
    ...(description && { excerpt: redactText(description) }) };
}

/** A workflow run attempt, from a `workflow_run` webhook or the runs list. */
export function workflowRunEntry(run: any): GitHubCheckEntry | undefined {
  const id = num(run?.id);
  const name = text(run?.name) ?? text(run?.display_title);
  if (!id || !name) return undefined;
  return { key: `run:${id}`, kind: "workflow-run", name, producer: "github-actions", state: runState(run.status, run.conclusion), id,
    runNumber: num(run.run_number), attempt: num(run.run_attempt) ?? 1, describedAt: iso(run.updated_at ?? run.run_started_at ?? run.created_at),
    ...(https(run.html_url) && { url: https(run.html_url) }) };
}

const REVIEW: Record<string, GitHubReviewEntry["state"]> = { approved: "approved", changes_requested: "changes-requested", commented: "commented", dismissed: "dismissed", pending: "pending" };
export function reviewEntry(review: any): (GitHubReviewEntry & { headSha: string }) | undefined {
  const id = num(review?.id);
  const reviewer = text(review?.user?.login, 100);
  const state = REVIEW[String(review?.state ?? "").toLowerCase()];
  if (!id || !reviewer || !state || !isSha(review.commit_id)) return undefined;
  return { id, reviewer, state, submittedAt: iso(review.submitted_at), headSha: review.commit_id, ...(https(review.html_url) && { url: https(review.html_url) }) };
}

export function pullRequestFacts(pr: any, host: string, githubRepositoryId: number): NonNullable<GitHubWebhookFacts["pullRequest"]> | undefined {
  const number = num(pr?.number);
  if (!number || !isSha(pr?.head?.sha)) return undefined;
  return { host, githubRepositoryId, number, headSha: pr.head.sha, headRef: text(pr.head.ref), baseRef: text(pr.base?.ref),
    state: pr.merged || pr.merged_at ? "merged" : pr.state === "closed" ? "closed" : "open", draft: !!pr.draft, describedAt: iso(pr.updated_at) };
}

// ───────── merging (order-independent) ─────────

export function mergeChecks(record: GitHubCiRecord, entries: GitHubCheckEntry[]) {
  let changed = false;
  for (const entry of entries) {
    const prior = record.checks[entry.key];
    if (prior && !later(entry, prior)) {
      // the same moment told again may still bring an excerpt fetched later
      if (prior.describedAt === entry.describedAt && prior.state === entry.state && !prior.excerpt && entry.excerpt) { prior.excerpt = entry.excerpt; changed = true; }
      continue;
    }
    record.checks[entry.key] = { ...entry, ...(prior?.excerpt && !entry.excerpt && prior.state === entry.state && { excerpt: prior.excerpt }) };
    changed = true;
  }
  return changed;
}

export function mergeReview(record: GitHubCiRecord, review: GitHubReviewEntry) {
  const prior = record.reviews[String(review.id)];
  // a dismissal keeps the original submission time, so it wins by state; otherwise the newer submission wins
  if (prior && prior.state === "dismissed") return false;
  if (prior && review.state !== "dismissed" && review.submittedAt <= prior.submittedAt && review.state === prior.state) return false;
  const { id, reviewer, state, submittedAt, url } = review;
  record.reviews[String(review.id)] = { id, reviewer, state, submittedAt, ...(url && { url }) };
  return true;
}

export function mergePullRequest(state: OperationalState, facts: NonNullable<GitHubWebhookFacts["pullRequest"]>, seenAt: string) {
  const id = pullId(facts.host, facts.githubRepositoryId, facts.number);
  const prior = state.githubPullRequests[id];
  const heads = prior?.heads ?? [];
  if (!heads.some(h => h.sha === facts.headSha)) {
    heads.push({ sha: facts.headSha, at: facts.describedAt === "1970-01-01T00:00:00.000Z" ? seenAt : facts.describedAt });
    heads.sort((a, b) => a.at.localeCompare(b.at));
  }
  if (prior && facts.describedAt < prior.describedAt) { prior.heads = heads; return prior; }
  const next: GitHubPullRequestRecord = { ...prior, ...facts, id, heads, ...(prior?.requiredChecks && { requiredChecks: prior.requiredChecks }) };
  state.githubPullRequests[id] = next;
  return next;
}

export function ciRecord(state: OperationalState, host: string, githubRepositoryId: number, headSha: string, at: string) {
  const id = ciId(host, githubRepositoryId, headSha);
  return state.githubCi[id] ??= { id, host, githubRepositoryId, headSha, checks: {}, reviews: {}, seen: {}, updatedAt: at };
}

// ───────── reading it back ─────────

export interface CiSummary {
  /** none: GitHub reported nothing for this head; needs-action: a run waits for approval or a person */
  state: "none" | "pending" | "passing" | "failing" | "needs-action";
  total: number; passed: number; failed: number; pending: number; waiting: number; other: number;
  /** names of the failing checks, statuses or workflows */
  failing: string[];
  /** names of runs waiting for an approval or another action on GitHub */
  waitingOn: string[];
  /** the current result of each check: the newest run per name (a re-run replaces the earlier one) */
  checks: GitHubCheckEntry[];
  /** suites requested by an App that has reported no runs yet */
  requested: string[];
  reviews: { approved: string[]; changesRequested: string[]; commented: number; dismissed: number };
}

export function summarize(record: GitHubCiRecord | undefined): CiSummary {
  const all = Object.values(record?.checks ?? {});
  // GitHub numbers runs in creation order, so of one name the run with the highest ID is the newest (a re-run is a new run in
  // the same suite). Check runs are grouped by suite too: two workflows' jobs of one name are two checks, not one re-run.
  const newest = (entries: GitHubCheckEntry[], group: (e: GitHubCheckEntry) => string) => {
    const by = new Map<string, GitHubCheckEntry>();
    for (const e of entries) { const k = group(e); const prior = by.get(k); if (!prior || (e.id ?? 0) > (prior.id ?? 0)) by.set(k, e); }
    return [...by.values()];
  };
  const runs = newest(all.filter(e => e.kind === "check-run"), e => `${e.producer}/${e.suiteId ?? ""}/${e.name}`);
  const statuses = all.filter(e => e.kind === "status");
  const workflows = newest(all.filter(e => e.kind === "workflow-run"), e => e.name);
  // GitHub Actions reports each job as a check run too: its workflow runs only count when its check runs are not visible,
  // but a workflow waiting for an approval is always shown
  const actionsJobs = runs.some(e => e.producer === "github-actions");
  const counted = [...runs, ...statuses, ...workflows.filter(w => !actionsJobs || ACTION.has(w.state))].sort((a, b) => a.name.localeCompare(b.name));
  const producersWithRuns = new Set(runs.map(r => r.producer));
  const requested = all.filter(e => e.kind === "check-suite" && !producersWithRuns.has(e.producer) && PENDING.has(e.state)).map(e => e.name);
  const n = (set: Set<GitHubCheckEntry["state"]>) => counted.filter(e => set.has(e.state));
  const failing = n(FAILING), waiting = n(ACTION), pending = n(PENDING), passed = counted.filter(e => e.state === "passed");
  const reviews = Object.values(record?.reviews ?? {});
  const latestBy = new Map<string, GitHubReviewEntry>();
  for (const r of reviews.filter(r => r.state !== "commented").sort((a, b) => a.submittedAt.localeCompare(b.submittedAt))) latestBy.set(r.reviewer, r);
  return {
    state: failing.length ? "failing" : waiting.length ? "needs-action" : pending.length || requested.length ? "pending" : counted.length ? "passing" : "none",
    total: counted.length, passed: passed.length, failed: failing.length, pending: pending.length, waiting: waiting.length,
    other: counted.length - failing.length - waiting.length - pending.length - passed.length,
    failing: [...new Set(failing.map(e => e.name))], waitingOn: [...new Set(waiting.map(e => e.name))], checks: counted, requested,
    reviews: { approved: [...latestBy.values()].filter(r => r.state === "approved").map(r => r.reviewer),
      changesRequested: [...latestBy.values()].filter(r => r.state === "changes-requested").map(r => r.reviewer),
      commented: reviews.filter(r => r.state === "commented").length, dismissed: reviews.filter(r => r.state === "dismissed").length },
  };
}

/** What each kind of result needs, in the words CI shows when it is not visible. */
export const VISIBILITY_GRANTS = { checks: "Checks read", statuses: "Commit statuses read", actions: "Actions read", reviews: "Pull requests read" } as const;
export type Visibility = Record<keyof typeof VISIBILITY_GRANTS, boolean>;

/** Where a pull-request delivery's CI comes from, or why it is not tracked. */
export function deliverySource(state: OperationalState, delivery: DeliveryRecord, legacyPolling = false):
  { tracked: true; host: string; githubRepositoryId?: number; via: "app" | "legacy-token"; visibility: Visibility; note?: string } | { tracked: false; note: string } {
  const pr = delivery.pullRequest;
  if (!pr) return { tracked: false, note: "Not a pull request delivery." };
  if (pr.via === "app" && pr.bindingId) {
    const binding = state.repositoryBindings[pr.bindingId];
    const installation = binding && state.githubInstallations[`${binding.connectionId}:${binding.installationId}`];
    const app = binding && state.githubApps[binding.connectionId];
    const none: Visibility = { checks: false, statuses: false, actions: false, reviews: false };
    if (!binding || !installation) return { tracked: true, host: binding?.host ?? "github.com", githubRepositoryId: pr.githubRepositoryId, via: "app", visibility: none, note: "Not visible: the repository is no longer bound in Studio." };
    if (!app || app.state !== "active") return { tracked: true, host: binding.host, githubRepositoryId: pr.githubRepositoryId, via: "app", visibility: none, note: "Not visible: the GitHub connection was revoked." };
    if (installation.state !== "active") return { tracked: true, host: binding.host, githubRepositoryId: pr.githubRepositoryId, via: "app", visibility: none,
      note: `Not visible: ${installation.state === "removed" ? "the GitHub App was uninstalled" : "the GitHub App installation is suspended"}.` };
    const has = (name: string) => ["read", "write", "admin"].includes(installation.permissions[name] ?? "");
    const visibility: Visibility = { checks: has("checks"), statuses: has("statuses"), actions: has("actions"), reviews: has("pull_requests") };
    const missing = (Object.keys(VISIBILITY_GRANTS) as (keyof Visibility)[]).filter(k => !visibility[k] && k !== "reviews");
    const note = !visibility.checks && !visibility.statuses && !visibility.actions ? "Not visible: grant Checks read."
      : missing.length ? `Partly visible: grant ${missing.map(k => VISIBILITY_GRANTS[k]).join(" and ")} to see everything.` : undefined;
    return { tracked: true, host: binding.host, githubRepositoryId: pr.githubRepositoryId, via: "app", visibility, ...(note && { note }) };
  }
  if (pr.via !== "personal-github" && !pr.personalGitHub && legacyPolling) {
    return { tracked: true, host: "github.com", githubRepositoryId: pr.githubRepositoryId, via: "legacy-token",
      visibility: { checks: true, statuses: true, actions: true, reviews: true }, note: "Read with the server token, by polling." };
  }
  return { tracked: false, note: "CI not tracked for this delivery." };
}

/** A pull-request delivery's current head, the pull request as GitHub last described it, and the CI for that exact head. */
export function deliveryCi(state: OperationalState, delivery: DeliveryRecord, legacyPolling = false) {
  const source = deliverySource(state, delivery, legacyPolling);
  const deliveredHead = delivery.ref?.split("@")[1];
  const pr = delivery.pullRequest;
  const repoId = source.tracked ? source.githubRepositoryId ?? pr?.githubRepositoryId : undefined;
  const host = source.tracked ? source.host : "github.com";
  const pull = repoId && pr?.number ? state.githubPullRequests[pullId(host, repoId, pr.number)] : undefined;
  const head = pull?.headSha ?? deliveredHead;
  const record = repoId && head ? state.githubCi[ciId(host, repoId, head)] : undefined;
  return { source, deliveredHead, head, pull, record, summary: summarize(record), headMoved: !!pull && !!deliveredHead && pull.headSha !== deliveredHead };
}

/** Pull-request deliveries of a task that are still in place (newest per repository first). */
export function pullRequestDeliveries(state: OperationalState, initiativeId: string): DeliveryRecord[] {
  const batches = new Set(Object.values(state.batches).filter(b => b.initiativeId === initiativeId).map(b => b.id));
  const all = Object.values(state.deliveries).filter(d => d.strategy === "pull-request" && d.outcome === "created" && d.pullRequest?.number && d.batchId && batches.has(d.batchId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const seen = new Set<string>();
  return all.filter(d => { const k = `${d.pullRequest!.owner}/${d.pullRequest!.repository}`.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}

/** wave2-B1: the attention items for a task's delivered drafts whose current head has failing CI. */
export function ciAttention(state: OperationalState, initiativeId: string, legacyPolling = false): { text: string; batchId?: string }[] {
  return pullRequestDeliveries(state, initiativeId).flatMap(d => {
    const ci = deliveryCi(state, d, legacyPolling);
    if (!ci.source.tracked || ci.pull && ci.pull.state !== "open" || ci.summary.state !== "failing") return [];
    const names = ci.summary.failing.slice(0, 3).join(", ") + (ci.summary.failing.length > 3 ? ` and ${ci.summary.failing.length - 3} more` : "");
    return [{ text: `CI is failing on the draft pull request for ${d.pullRequest!.owner}/${d.pullRequest!.repository}: ${names}`, batchId: d.batchId }];
  });
}
