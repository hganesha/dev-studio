import { createHash } from "node:crypto";
import type { GitHubMergeability, GitHubMergeAuthorization, GitHubMergeMethod, GitHubMergeMode, GitHubMergeOperation, GitHubMergeRequirement,
  GitHubPermissions } from "../contracts/index.ts";
import { newId, nowIso } from "../common/canonical.ts";
import type { OperationalStore } from "../persistence/store.ts";
import type { EventLedger } from "../evidence-ledger/ledger.ts";
import { scrubSecrets } from "../persistence/secrets.ts";
import { GitHubAccessError } from "./broker.ts";
import { grants, missingPermissions, OPERATION_PERMISSIONS, PERMISSION_WORDS, type GitHubOperationKind } from "./permissions.ts";
import type { GitHubService } from "./service.ts";
import { checkRunEntry, ciId, ciRecord, isSha, mergeChecks, mergePullRequest, pullId, pullRequestDeliveries, pullRequestFacts, summarize } from "./ci-model.ts";

/**
 * wave3-B1: governed merge and merge queue (docs/github-integration-plan.md §5 "Merge policy", Phase 5).
 *
 * - Readiness is GitHub's own view, read at the moment of the request: the pull request's mergeability, the base branch and its
 *   rules, the required checks from the producers the rules expect on the exact head, and the required reviews. Studio's own
 *   verification and anything a harness said never count, and Studio's own App can never supply a required approval.
 * - An approver authorizes one merge, bound to the actor, repository ID, pull request node ID, head, base branch and base SHA,
 *   method, mode and the rules' revision. At submission Studio reads GitHub again; any difference makes the authorization stale
 *   and nothing is sent.
 * - Each request is journalled before it is sent. A lost answer is reconciled by reading GitHub, never by sending again.
 *   `requested`, `queued`, `rejected` and `merged` are kept apart; the merge commit is recorded from GitHub.
 */

const METHODS: GitHubMergeMethod[] = ["merge", "squash", "rebase"];
const MODES: GitHubMergeMode[] = ["direct", "queue"];
const MAY_AUTHORIZE = new Set(["approver", "admin"]);
/** GitHub's `mergeable_state` values that still allow a merge: `unstable` is a failing check the rules do not require. */
const MERGEABLE_STATES = new Set(["clean", "unstable", "has_hooks"]);
const PASSING = new Set(["success", "neutral", "skipped"]);
const short = (sha?: string) => sha ? sha.slice(0, 8) : "nothing";
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Who asks: a signed-in person and their role. Undefined on a loopback controller with no sign-in (one person, the owner). */
export interface MergeActor { id: string; role: string }

/** A refusal that carries what GitHub says now, so the panel can show the new facts beside the reason. */
export class MergeRefusal extends GitHubAccessError {
  constructor(message: string, readonly reasons: string[], readonly entry?: MergePanelEntry) { super(message, 409); }
}

export interface MergePanelEntry {
  deliveryId: string;
  repository: string;
  number: number;
  url?: string;
  /** false: Studio cannot merge this one (not an App delivery, binding unusable); `note` says why and the link goes to GitHub */
  supported: boolean;
  note?: string;
  /** the commit Studio delivered, and the pull request's head as GitHub last described it */
  deliveredHead?: string;
  head?: string;
  pullState: "open" | "closed" | "merged";
  draft: boolean;
  /** GitHub's view as Studio last read it, and why it may no longer describe GitHub */
  facts?: GitHubMergeability;
  stale?: string[];
  /** what the installation lets Studio do here, and the grant each missing action needs */
  permissions: { merge: boolean; readyForReview: boolean; detail?: string };
  merge?: GitHubMergeOperation;
  readyForReview?: GitHubMergeOperation;
  /** the newest authorization that was not used (stale or refused), with why */
  unused?: Pick<GitHubMergeAuthorization, "id" | "actor" | "state" | "reasons" | "authorizedAt" | "headSha">;
  /** checks on the merge commit (after a merge) and on the merge group (while queued) */
  postMerge?: { state: string; total: number; failing: string[] };
  mergeGroup?: { state: string; total: number; failing: string[] };
}

export interface GitHubMergeDeps {
  store: OperationalStore; ledger: EventLedger; svc: GitHubService;
  /**
   * How long an operation whose answer was lost stays unsettled while GitHub still shows the pull request open on the same
   * head. GitHub can accept a merge and report it a moment later, so "not merged yet" is not "rejected" until this passes.
   */
  unknownOutcomeGraceMs?: number;
}
export const UNKNOWN_OUTCOME_GRACE_MS = 10 * 60_000;

type Target = ReturnType<ReturnType<typeof targets>>;
const targets = (d: GitHubMergeDeps) => (initiativeId: string, deliveryId: string) => {
  const st = d.store.state;
  const delivery = st.deliveries[deliveryId];
  const batch = delivery?.batchId ? st.batches[delivery.batchId] : undefined;
  if (!delivery || !batch || batch.initiativeId !== initiativeId || delivery.strategy !== "pull-request" || !delivery.pullRequest?.number) {
    throw new GitHubAccessError("This task has no such pull request delivery.", 404);
  }
  const pr = delivery.pullRequest;
  const number = pr.number!;
  if (pr.via !== "app" || !pr.bindingId) throw new GitHubAccessError("Studio merges only pull requests it delivered through the GitHub App. Merge this one on GitHub.", 409);
  const named = st.repositoryBindings[pr.bindingId];
  if (!named) throw new GitHubAccessError("This pull request names a GitHub binding Studio no longer has.", 409);
  const { binding, app, installation } = d.svc.requireBinding(named.repositoryId, pr.studioWorkspaceId);
  if (binding.id !== named.id || binding.githubRepositoryId !== pr.githubRepositoryId) throw new GitHubAccessError("The pull request's repository is no longer the one bound in Studio.", 409);
  const scope = (operation: GitHubOperationKind) => ({ connectionId: app.id, installationId: binding.installationId, operation, repositoryIds: [binding.githubRepositoryId] });
  return { initiativeId, delivery, number, binding, app, installation, scope, host: binding.host, repoId: binding.githubRepositoryId,
    api: `/repos/${encodeURIComponent(binding.owner)}/${encodeURIComponent(binding.name)}`, url: `https://${app.host}/${binding.owner}/${binding.name}/pull/${number}` };
};

/** The grant an action needs, in the words Settings uses ("Contents write"). */
function grantWords(granted: GitHubPermissions | undefined, operation: GitHubOperationKind) {
  return missingPermissions(granted, OPERATION_PERMISSIONS[operation]).map(p => `${PERMISSION_WORDS[p.split(":")[0]] ?? p.split(":")[0]} ${p.split(":")[1]}`).join(" and ");
}

export function createGitHubMerge(d: GitHubMergeDeps) {
  const s = () => d.store.state;
  const target = targets(d);
  const locks = new Map<string, Promise<unknown>>();
  let timer: NodeJS.Timeout | undefined;
  const known = () => d.svc.broker.secrets();

  /** One pull request's reads and writes run one at a time. */
  function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const before = locks.get(key) ?? Promise.resolve();
    const next = before.catch(() => undefined).then(fn);
    locks.set(key, next.finally(() => { if (locks.get(key) === next) locks.delete(key); }).catch(() => undefined));
    return next;
  }
  const lockKey = (t: Target) => `${t.binding.id}:${t.number}`;

  function emit(eventType: string, initiativeId: string, payload: Record<string, unknown>, actor?: string) {
    d.ledger.emitEvent({ eventType, initiativeId, ...(actor && { actor: { type: "human", identity: actor } as const }), payload });
  }

  function mayAuthorize(actor: MergeActor | undefined) {
    if (actor && !MAY_AUTHORIZE.has(actor.role)) throw new GitHubAccessError("Only an approver can authorize a merge or mark a pull request ready for review.", 403);
    return actor?.id ?? "local";
  }

  async function getJson(t: Target, operation: GitHubOperationKind, path: string): Promise<{ status: number; data?: any }> {
    const response = await d.svc.broker.asInstallation(t.scope(operation), path);
    return { status: response.status, data: response.ok ? await response.json() : undefined };
  }
  async function list(t: Target, operation: GitHubOperationKind, path: string, field?: string): Promise<any[]> {
    const out: any[] = [];
    for (let page = 1; page <= 5; page++) {
      const { data } = await getJson(t, operation, `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      const batch = (field ? data?.[field] : data) ?? [];
      if (!Array.isArray(batch)) break;
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  // ───────── readiness: GitHub's view, now ─────────

  async function readPull(t: Target) {
    if (!grants(t.installation.permissions, "reviews")) throw new GitHubAccessError("Studio cannot read this pull request: grant Pull requests read on GitHub, then refresh the connection.");
    const { status, data: pull } = await getJson(t, "reviews", `${t.api}/pulls/${t.number}`);
    if (!pull) throw new Error(`could not read pull request #${t.number} from GitHub (HTTP ${status})`);
    if (pull.number !== t.number || !isSha(pull.head?.sha) || typeof pull.node_id !== "string" || typeof pull.base?.ref !== "string") throw new Error("GitHub returned a pull request Studio cannot read");
    const facts = pullRequestFacts(pull, t.host, t.repoId);
    if (facts) d.store.mutate(st => { mergePullRequest(st, facts, nowIso()); });
    return pull as { node_id: string; number: number; state: string; draft?: boolean; merged?: boolean; merged_at?: string | null; merge_commit_sha?: string | null;
      mergeable?: boolean | null; mergeable_state?: string; head: { sha: string }; base: { ref: string } };
  }

  /** Read everything readiness depends on, from GitHub, and record it as the pull request's mergeability. */
  async function read(t: Target): Promise<GitHubMergeability> {
    const pull = await readPull(t);
    const head = pull.head.sha, base = pull.base.ref;
    const granted = t.installation.permissions;
    const branch = await getJson(t, "fetch", `${t.api}/branches/${encodeURIComponent(base)}`);
    const baseSha = branch.data?.commit?.sha;
    if (!isSha(baseSha)) throw new Error(`could not read the base branch ${base} from GitHub (HTTP ${branch.status})`);
    const rulesRead = await getJson(t, "read", `${t.api}/rules/branches/${encodeURIComponent(base)}`);
    const rules: any[] = Array.isArray(rulesRead.data) ? rulesRead.data : [];
    const repo = (await getJson(t, "read", `/repositories/${t.repoId}`)).data ?? {};
    const requirements: GitHubMergeRequirement[] = [];
    const add = (r: GitHubMergeRequirement) => requirements.push(r);

    add({ key: "open", kind: "open", label: "The pull request is open", met: pull.state === "open" && !pull.merged,
      ...(pull.merged ? { detail: "It is already merged." } : pull.state !== "open" && { detail: "It was closed on GitHub." }) });
    add({ key: "ready-for-review", kind: "ready-for-review", label: "Ready for review, not a draft", met: !pull.draft,
      ...(pull.draft && { detail: "It is still a draft. Mark it ready for review first." }) });
    if (!rulesRead.data) add({ key: "rules", kind: "rule", label: "GitHub reports the branch's rules", met: false, detail: `Studio could not read ${base}'s rules from GitHub (HTTP ${rulesRead.status}). Recheck in a moment.` });

    // required checks: the rules' own, and classic branch protection's (both name the app expected to report each one)
    const required = new Map<string, number | undefined>();
    for (const rule of rules.filter(r => r?.type === "required_status_checks")) {
      for (const c of rule.parameters?.required_status_checks ?? []) if (typeof c?.context === "string") required.set(c.context.slice(0, 200), Number.isSafeInteger(c.integration_id) ? c.integration_id : required.get(c.context));
    }
    for (const c of branch.data?.protection?.required_status_checks?.checks ?? []) {
      if (typeof c?.context === "string") required.set(c.context.slice(0, 200), Number.isSafeInteger(c.app_id) && c.app_id > 0 ? c.app_id : required.get(c.context));
    }
    if (required.size) {
      const canSee = grants(granted, "checks");
      const runs = canSee ? await list(t, "checks", `${t.api}/commits/${head}/check-runs`, "check_runs") : [];
      const statuses = grants(granted, "statuses") ? await list(t, "statuses", `${t.api}/commits/${head}/statuses`) : [];
      if (canSee) {
        const entries = runs.flatMap(r => checkRunEntry(r, text => scrubSecrets(text, known()).slice(0, 600)) ?? []);
        d.store.mutate(st => { const record = ciRecord(st, t.host, t.repoId, head, nowIso()); if (mergeChecks(record, entries)) record.updatedAt = nowIso(); });
      }
      for (const [context, appId] of [...required].sort(([a], [b]) => a.localeCompare(b))) {
        const label = `Check “${context}” passed on this commit`;
        if (!canSee) { add({ key: `check:${context}`, kind: "check", label, met: false, detail: "Studio cannot see checks here: grant Checks read on GitHub, then refresh the connection." }); continue; }
        const named = runs.filter(r => r?.name === context).sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
        const expected = appId === undefined ? named : named.filter(r => r.app?.id === appId);
        const run = expected[0];
        const status = appId === undefined ? statuses.filter(x => x?.context === context).sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0] : undefined;
        if (run?.status === "completed" && PASSING.has(run.conclusion)) { add({ key: `check:${context}`, kind: "check", label, met: true }); continue; }
        if (!run && status?.state === "success") { add({ key: `check:${context}`, kind: "check", label, met: true }); continue; }
        const detail = run ? (run.status !== "completed" ? "It is still running." : `It ended ${String(run.conclusion ?? "without a result").replace(/_/g, " ")}.`)
          : named.length ? `It was reported by ${[...new Set(named.map(r => r.app?.slug ?? "another app"))].join(", ")}, not by the app the rules expect, so it does not count.`
          : status ? (status.state === "pending" ? "It is still running." : `It ended ${status.state}.`)
          : "GitHub has no result for it on this commit yet.";
        add({ key: `check:${context}`, kind: "check", label, met: false, detail });
      }
    }

    // required reviews: approvals on this exact commit, from someone other than Studio's own App
    // review fix: a repository ruleset and an organization ruleset can both apply; the strictest of each setting wins
    const prRules = rules.filter(r => r?.type === "pull_request").map(r => r?.parameters ?? {});
    const prRule: any = prRules.length ? {
      required_approving_review_count: Math.max(0, ...prRules.map(p => Number.isSafeInteger(p.required_approving_review_count) ? p.required_approving_review_count : 0)),
      require_code_owner_review: prRules.some(p => p.require_code_owner_review), require_last_push_approval: prRules.some(p => p.require_last_push_approval),
      required_review_thread_resolution: prRules.some(p => p.required_review_thread_resolution), dismiss_stale_reviews_on_push: prRules.some(p => p.dismiss_stale_reviews_on_push),
      ...(prRules.some(p => Array.isArray(p.allowed_merge_methods)) && {
        allowed_merge_methods: METHODS.filter(m => prRules.every(p => !Array.isArray(p.allowed_merge_methods) || p.allowed_merge_methods.includes(m))) }),
    } : undefined;
    const needed = Number.isSafeInteger(prRule?.required_approving_review_count) ? prRule.required_approving_review_count as number : 0;
    if (prRule) {
      const reviews = await list(t, "reviews", `${t.api}/pulls/${t.number}/reviews`);
      const bot = `${t.app.slug}[bot]`.toLowerCase();
      const latest = new Map<string, any>();
      for (const r of reviews.filter(r => typeof r?.user?.login === "string" && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(String(r.state).toUpperCase()))
        .sort((a, b) => String(a.submitted_at).localeCompare(String(b.submitted_at)))) latest.set(r.user.login, r);
      const approved = [...latest.values()].filter(r => String(r.state).toUpperCase() === "APPROVED");
      const counted = approved.filter(r => r.commit_id === head && r.user.login.toLowerCase() !== bot);
      const earlier = approved.filter(r => r.commit_id !== head && r.user.login.toLowerCase() !== bot).map(r => r.user.login);
      const self = approved.some(r => r.user.login.toLowerCase() === bot);
      const changes = [...latest.values()].filter(r => String(r.state).toUpperCase() === "CHANGES_REQUESTED").map(r => r.user.login);
      const notes = [
        counted.length && `Approved by ${counted.map(r => r.user.login).join(", ")}.`,
        earlier.length && `${earlier.join(", ")} approved an earlier commit; approvals count only on this one.`,
        self && "Studio's own GitHub App cannot approve its own pull request.",
        changes.length && `${changes.join(", ")} asked for changes.`,
      ].filter(Boolean) as string[];
      add({ key: "reviews", kind: "review", label: needed ? `${plural(needed, "approving review")} on this commit` : "No one has asked for changes",
        met: counted.length >= needed && !changes.length, ...(notes.length && { detail: notes.join(" ") }) });
    }

    // what GitHub alone decides (Studio shows GitHub's answer for these, it does not judge them)
    const githubSays = pull.mergeable === true && MERGEABLE_STATES.has(pull.mergeable_state ?? "");
    const decides: [boolean, string, string][] = [
      [!!prRule?.require_code_owner_review, "code-owners", "Code owners approved"],
      [!!prRule?.require_last_push_approval, "last-push", "Someone other than the last pusher approved"],
      [!!prRule?.required_review_thread_resolution, "threads", "Review conversations are resolved"],
      [rules.some(r => r?.type === "required_deployments"), "deployments", "Required deployments succeeded"],
      [rules.some(r => r?.type === "required_signatures"), "signatures", "Commits are signed"],
    ];
    for (const [applies, key, label] of decides) if (applies) add({ key: `rule:${key}`, kind: "rule", label, met: githubSays, detail: "GitHub decides this one; Studio reads its answer." });
    const stateWords: Record<string, string> = {
      blocked: "GitHub is holding it back: something its rules require is missing.", behind: `The branch is behind ${base}. Update it on GitHub first.`,
      dirty: "It has conflicts with the base branch.", draft: "It is a draft.", unknown: "GitHub is still working this out. Recheck in a moment.",
    };
    add({ key: "mergeable", kind: "mergeable", label: "GitHub says it can be merged", met: githubSays,
      ...(!githubSays && { detail: pull.mergeable === null || pull.mergeable === undefined ? stateWords.unknown : stateWords[pull.mergeable_state ?? ""] ?? `GitHub reports “${pull.mergeable_state}”.` }) });

    // the mode and methods the rules and the repository allow
    // review fix: every merge queue rule counts; they must agree on the method, or none is allowed
    const queueRules = rules.filter(r => r?.type === "merge_queue");
    const queueMethods = [...new Set(queueRules.map(r => String(r.parameters?.merge_method ?? "MERGE").toLowerCase()))];
    const queueRule = queueRules.length ? { parameters: { merge_method: queueMethods.length === 1 ? queueMethods[0] : "" } } : undefined;
    const mode: GitHubMergeMode = queueRule ? "queue" : "direct";
    let methods = METHODS.filter(m => repo[{ merge: "allow_merge_commit", squash: "allow_squash_merge", rebase: "allow_rebase_merge" }[m]] !== false);
    if (Array.isArray(prRule?.allowed_merge_methods)) methods = methods.filter(m => prRule.allowed_merge_methods.includes(m));
    if (rules.some(r => r?.type === "required_linear_history")) methods = methods.filter(m => m !== "merge");
    if (queueRule) methods = [String(queueRule.parameters?.merge_method ?? "MERGE").toLowerCase() as GitHubMergeMethod].filter(m => METHODS.includes(m));
    if (!methods.length) add({ key: "method", kind: "rule", label: "A merge method is allowed", met: false, detail: "The repository's settings and rules leave no merge method Studio can use." });

    const canMerge = grants(granted, "merge");
    add({ key: "permission", kind: "permission", label: "Studio's GitHub App may merge here", met: canMerge,
      ...(!canMerge && { detail: `Merging needs ${grantWords(granted, "merge")} on the GitHub App installation. Grant it on GitHub, then refresh the connection in Settings → Connections.` }) });

    const policyRevision = createHash("sha256").update(JSON.stringify({
      mode, methods, required: [...required].sort(([a], [b]) => a.localeCompare(b)),
      review: prRule ? { needed, codeOwners: !!prRule.require_code_owner_review, lastPush: !!prRule.require_last_push_approval, threads: !!prRule.required_review_thread_resolution,
        dismissStale: !!prRule.dismiss_stale_reviews_on_push } : null,
      other: [...new Set(rules.map(r => String(r?.type)))].sort(),
    })).digest("hex").slice(0, 16);

    const prior = s().githubPullRequests[pullId(t.host, t.repoId, t.number)]?.mergeability;
    const changed = prior ? [
      prior.headSha !== head && `The head moved from ${short(prior.headSha)} to ${short(head)}.`,
      prior.baseBranch !== base && `The target changed from ${prior.baseBranch} to ${base}.`,
      prior.baseBranch === base && prior.baseSha !== baseSha && `${base} moved from ${short(prior.baseSha)} to ${short(baseSha)}.`,
      prior.policyRevision !== policyRevision && `${base}'s rules changed.`,
    ].filter(Boolean) as string[] : [];
    const facts: GitHubMergeability = { pullRequestNodeId: pull.node_id, headSha: head, baseBranch: base, baseSha, mergeable: pull.mergeable ?? null,
      mergeableState: pull.mergeable_state ?? "unknown", mode, methods, requirements, ready: requirements.every(r => r.met), policyRevision, checkedAt: nowIso(),
      ...(changed.length && { changed }) };
    d.store.mutate(st => { const record = st.githubPullRequests[pullId(t.host, t.repoId, t.number)]; if (record) record.mergeability = facts; });
    return facts;
  }

  // ───────── the journal ─────────

  function journal(op: Omit<GitHubMergeOperation, "attempts" | "createdAt" | "updatedAt" | "state">): GitHubMergeOperation {
    return d.store.mutate(st => {
      const entry = st.githubMerges[op.key] ?? { ...op, state: "requested" as const, attempts: 0, createdAt: nowIso(), updatedAt: nowIso() };
      entry.attempts++;
      entry.updatedAt = nowIso();
      st.githubMerges[op.key] = entry;
      return entry;
    });
  }
  function settle(op: GitHubMergeOperation, state: GitHubMergeOperation["state"], extra: Partial<GitHubMergeOperation> = {}) {
    const was = op.state;
    d.store.mutate(() => Object.assign(op, extra, { state, updatedAt: nowIso() }));
    if (was === state) return; // each change is recorded once (a queue position moving is not a change of state)
    const event = op.kind === "ready-for-review" ? (state === "done" ? "github.pull-request.ready" : `github.pull-request.ready.${state}`) : `github.merge.${state}`;
    emit(event, op.initiativeId, { key: op.key, deliveryId: op.deliveryId, githubRepositoryId: op.githubRepositoryId, number: op.pullRequestNumber,
      head: op.headSha, ...(op.mode && { mode: op.mode, method: op.method }), ...(op.mergeCommitSha && { mergeCommitSha: op.mergeCommitSha }), ...(op.detail && { detail: op.detail }) },
      op.actor === "local" ? undefined : op.actor);
  }
  const unsettled = (t: Target, kind: GitHubMergeOperation["kind"]) => Object.values(s().githubMerges)
    .filter(op => op.kind === kind && op.bindingId === t.binding.id && op.pullRequestNumber === t.number && (op.state === "requested" || op.state === "queued"));

  const message = (data: any, fallback: string) => {
    const text = typeof data?.message === "string" ? data.message : Array.isArray(data?.errors) && typeof data.errors[0]?.message === "string" ? data.errors[0].message : fallback;
    return scrubSecrets(text, known()).slice(0, 300);
  };

  /**
   * An operation whose outcome Studio does not know (sent, then the answer was lost, or Studio stopped): read the pull request,
   * and for a queue the merge queue entry, and settle from what GitHub says. Never sends the request again.
   */
  // review fix: an unknown outcome on an open pull request with the same head may still become a merge, so it stays requested
  // (the poll and a restart read it again) until the grace period passes; a moved head can no longer merge this request.
  const grace = d.unknownOutcomeGraceMs ?? UNKNOWN_OUTCOME_GRACE_MS;
  const stillPending = (op: GitHubMergeOperation, pull: { head: { sha: string } }) =>
    pull.head.sha === op.headSha && Date.now() - Date.parse(op.createdAt) < grace;
  const keepWaiting = (op: GitHubMergeOperation) => d.store.mutate(() => {
    op.detail = "Studio did not hear back from GitHub, and GitHub does not show it merged yet. Studio is checking again and will not send it twice.";
    op.updatedAt = nowIso();
  });

  async function reconcile(op: GitHubMergeOperation): Promise<GitHubMergeOperation> {
    if (op.state !== "requested" && op.state !== "queued") return op;
    const t = target(op.initiativeId, op.deliveryId);
    const pull = await readPull(t);
    if (pull.merged) {
      if (op.kind === "ready-for-review") { settle(op, "done", { detail: "It was merged on GitHub." }); return op; }
      settle(op, "merged", { ...(isSha(pull.merge_commit_sha) && { mergeCommitSha: pull.merge_commit_sha }), detail: "GitHub confirms the merge." });
      await afterMerge(t, op);
      return op;
    }
    if (pull.state !== "open") { settle(op, "rejected", { detail: "It was closed on GitHub without being merged." }); return op; }
    if (op.kind === "ready-for-review") {
      if (!pull.draft) settle(op, "done", { detail: "GitHub shows it ready for review." });
      else settle(op, "rejected", { detail: "GitHub still shows a draft. Studio did not ask again." });
      return op;
    }
    if (op.mode === "queue") {
      const entry = await queueEntry(t);
      if (entry) {
        settle(op, "queued", { queue: entry, detail: `In the merge queue${entry.position ? ` at position ${entry.position}` : ""}.` });
        if (entry.mergeGroupSha) await readChecks(t, entry.mergeGroupSha);
      } else if (op.state === "requested" && stillPending(op, pull)) keepWaiting(op);
      else settle(op, "rejected", { detail: op.state === "queued" ? "GitHub took it out of the merge queue without merging it." : "GitHub did not add it to the merge queue. Studio did not ask again." });
      return op;
    }
    if (stillPending(op, pull)) { keepWaiting(op); return op; }
    settle(op, "rejected", { detail: "GitHub has not merged it. Studio did not send the request again; recheck and authorize a new merge." });
    return op;
  }

  async function queueEntry(t: Target) {
    const response = await d.svc.broker.graphql(t.scope("reviews"), `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { mergeQueueEntry { id state position headCommit { oid } } } } }`,
    { owner: t.binding.owner, name: t.binding.name, number: t.number });
    if (!response.ok) throw new Error(`could not read the merge queue from GitHub (HTTP ${response.status})`);
    const body = await response.json() as any;
    const entry = body?.data?.repository?.pullRequest?.mergeQueueEntry;
    if (!entry) return undefined;
    return { entryId: typeof entry.id === "string" ? entry.id : undefined, state: typeof entry.state === "string" ? entry.state.toLowerCase() : undefined,
      position: Number.isSafeInteger(entry.position) ? entry.position : undefined, mergeGroupSha: isSha(entry.headCommit?.oid) ? entry.headCommit.oid : undefined };
  }

  /** Check runs for a merge group or a merge commit, kept like any other commit's CI. */
  async function readChecks(t: Target, sha: string) {
    if (!grants(t.installation.permissions, "checks")) return;
    const runs = await list(t, "checks", `${t.api}/commits/${sha}/check-runs`, "check_runs");
    const entries = runs.flatMap(r => checkRunEntry(r, text => scrubSecrets(text, known()).slice(0, 600)) ?? []);
    d.store.mutate(st => { const record = ciRecord(st, t.host, t.repoId, sha, nowIso()); mergeChecks(record, entries); record.updatedAt = nowIso(); record.seen.pollAt = nowIso(); });
  }
  /** After a merge: post-merge CI on the actual merge commit is tracked as another check. */
  async function afterMerge(t: Target, op: GitHubMergeOperation) {
    await readPull(t).catch(() => undefined);
    if (op.mergeCommitSha) await readChecks(t, op.mergeCommitSha).catch(() => undefined);
  }

  // ───────── actions ─────────

  /** Read GitHub again for one pull request (or every one of a task): settle what was sent, and refresh readiness. */
  async function recheck(initiativeId: string, deliveryId?: string) {
    const ids = deliveryId ? [deliveryId] : pullRequestDeliveries(s(), initiativeId).filter(dl => dl.pullRequest?.via === "app").map(dl => dl.id);
    const notes: { deliveryId: string; note: string }[] = [];
    for (const id of ids) {
      try {
        const t = target(initiativeId, id);
        await serial(lockKey(t), async () => {
          for (const op of [...unsettled(t, "merge"), ...unsettled(t, "ready-for-review")]) await reconcile(op);
          const merged = Object.values(s().githubMerges).find(op => op.kind === "merge" && op.bindingId === t.binding.id && op.pullRequestNumber === t.number && op.state === "merged");
          if (merged) await afterMerge(t, merged); else await read(t);
        });
      } catch (e) { notes.push({ deliveryId: id, note: scrubSecrets(e instanceof Error ? e.message : String(e), known()) }); }
    }
    return { notes, pullRequests: panel(initiativeId).pullRequests };
  }

  /** Mark a Studio draft ready for review: its own audited action, before any merge. */
  async function markReady(initiativeId: string, input: Record<string, unknown>, actor: MergeActor | undefined) {
    const by = mayAuthorize(actor);
    const t = target(initiativeId, String(input.deliveryId ?? ""));
    return serial(lockKey(t), async () => {
      for (const op of unsettled(t, "ready-for-review")) await reconcile(op);
      const facts = await read(t);
      const entry = () => panel(initiativeId).pullRequests.find(p => p.deliveryId === t.delivery.id);
      if (input.headSha !== facts.headSha) throw new MergeRefusal("GitHub changed since you looked. Check the new facts and try again.", [`The head is ${short(facts.headSha)} now, not ${short(String(input.headSha ?? ""))}.`], entry());
      const draft = facts.requirements.find(r => r.key === "ready-for-review")?.met === false;
      if (!draft) throw new MergeRefusal("It is already ready for review.", [], entry());
      if (!grants(t.installation.permissions, "ready-for-review")) {
        throw new MergeRefusal(`Marking it ready needs ${grantWords(t.installation.permissions, "ready-for-review")} on the GitHub App installation.`, [], entry());
      }
      await d.svc.broker.token(t.scope("ready-for-review")); // a credential GitHub will not issue stops here, before anything is journalled
      const op = journal({ key: `ready:${t.binding.id}:${t.number}:${facts.headSha}:${newId("RDY")}`, kind: "ready-for-review", initiativeId, deliveryId: t.delivery.id,
        bindingId: t.binding.id, githubRepositoryId: t.repoId, pullRequestNumber: t.number, pullRequestNodeId: facts.pullRequestNodeId, headSha: facts.headSha,
        baseBranch: facts.baseBranch, actor: by });
      emit("github.pull-request.ready.requested", initiativeId, { key: op.key, deliveryId: op.deliveryId, number: t.number, head: facts.headSha }, by);
      let response: Response | undefined;
      try {
        response = await d.svc.broker.graphql(t.scope("ready-for-review"), `mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`,
          { id: facts.pullRequestNodeId });
      } catch { response = undefined; }
      const body = response?.ok ? await response.json().catch(() => undefined) as any : undefined;
      if (response && response.ok && body?.data?.markPullRequestReadyForReview?.pullRequest?.isDraft === false) settle(op, "done", { detail: "Marked ready for review." });
      else if (response && (response.ok ? Array.isArray(body?.errors) : response.status < 500)) settle(op, "rejected", { detail: `GitHub refused: ${message(body, `HTTP ${response.status}`)}` });
      else await reconcile(op).catch(() => undefined);
      await read(t).catch(() => undefined);
      return { operation: op, entry: entry() };
    });
  }

  /**
   * Authorize and submit one merge. The authorization names what the approver saw; Studio reads GitHub again and sends only if
   * GitHub still says the same and every requirement is met.
   */
  async function merge(initiativeId: string, input: Record<string, unknown>, actor: MergeActor | undefined) {
    const by = mayAuthorize(actor);
    const t = target(initiativeId, String(input.deliveryId ?? ""));
    const method = input.method as GitHubMergeMethod, mode = input.mode as GitHubMergeMode;
    if (!isSha(input.headSha) || !isSha(input.baseSha) || typeof input.baseBranch !== "string" || !input.baseBranch || !METHODS.includes(method) || !MODES.includes(mode) ||
        typeof input.policyRevision !== "string" || !input.policyRevision) {
      throw new GitHubAccessError("An authorization names the head, the base branch and its commit, the method, the mode and the rules' revision you saw.", 400);
    }
    return serial(lockKey(t), async () => {
      const seen = s().githubPullRequests[pullId(t.host, t.repoId, t.number)]?.mergeability;
      const auth: GitHubMergeAuthorization = { id: newId("MAUTH"), actor: by, ...(actor && { role: actor.role }), initiativeId, deliveryId: t.delivery.id,
        githubRepositoryId: t.repoId, pullRequestNodeId: typeof input.pullRequestNodeId === "string" ? input.pullRequestNodeId.slice(0, 200) : seen?.pullRequestNodeId ?? "", pullRequestNumber: t.number, headSha: input.headSha as string,
        baseBranch: input.baseBranch as string, baseSha: input.baseSha as string, method, mode, policyRevision: input.policyRevision as string, authorizedAt: nowIso(), state: "authorized" };
      d.store.mutate(st => { st.githubMergeAuthorizations[auth.id] = auth; });
      emit("github.merge.authorized", initiativeId, { authorizationId: auth.id, deliveryId: auth.deliveryId, githubRepositoryId: auth.githubRepositoryId, number: t.number,
        head: auth.headSha, baseBranch: auth.baseBranch, baseSha: auth.baseSha, method, mode, policyRevision: auth.policyRevision }, by);
      const refuse = (state: "stale" | "refused", text: string, reasons: string[]): never => {
        d.store.mutate(() => Object.assign(auth, { state, reasons }));
        emit(`github.merge.${state}`, initiativeId, { authorizationId: auth.id, deliveryId: auth.deliveryId, number: t.number, reasons }, by);
        throw new MergeRefusal(text, reasons, panel(initiativeId).pullRequests.find(p => p.deliveryId === t.delivery.id));
      };

      // something already sent for this pull request is settled from GitHub first; while it is open, nothing else is sent
      for (const op of unsettled(t, "merge")) await reconcile(op);
      const open = unsettled(t, "merge")[0] ?? Object.values(s().githubMerges).find(op => op.kind === "merge" && op.bindingId === t.binding.id && op.pullRequestNumber === t.number && op.state === "merged");
      if (open) refuse("refused", open.state === "merged" ? "It is already merged." : "A merge for this pull request is already with GitHub.", [open.detail ?? `It is ${open.state}.`]);

      // GitHub now, against what the approver saw
      const shown = Array.isArray(input.requirements) ? (input.requirements as unknown[]).slice(0, 100).flatMap(r => {
        const x = r as Record<string, unknown>;
        return typeof x?.key === "string" && typeof x.met === "boolean" ? [{ key: x.key.slice(0, 200), met: x.met, detail: typeof x.detail === "string" ? x.detail.slice(0, 500) : undefined }] : [];
      }) : undefined;
      const saw = shown ?? seen?.requirements;
      const fresh = await read(t);
      const reasons = [
        fresh.headSha !== auth.headSha && `The head moved from ${short(auth.headSha)} to ${short(fresh.headSha)} on GitHub.`,
        fresh.baseBranch !== auth.baseBranch && `The target changed from ${auth.baseBranch} to ${fresh.baseBranch}.`,
        fresh.baseBranch === auth.baseBranch && fresh.baseSha !== auth.baseSha && `${fresh.baseBranch} moved from ${short(auth.baseSha)} to ${short(fresh.baseSha)}.`,
        fresh.policyRevision !== auth.policyRevision && `${fresh.baseBranch}'s rules changed.`,
        fresh.mode !== auth.mode && (fresh.mode === "queue" ? "The rules now require the merge queue." : "The rules no longer use a merge queue."),
        fresh.mode === auth.mode && !fresh.methods.includes(method) && `A ${method} merge is not allowed now.`,
        // reviews, required checks or the permission that read differently from what the approver saw
        // review fix: compare with the requirements the approver's panel showed (sent with the authorization), not with whatever
        // a later Recheck stored; an API caller that sends none is compared with Studio's last read, as before
        ...(saw && (shown || seen!.headSha === fresh.headSha) ? fresh.requirements.flatMap(r => {
          const before = saw.find(x => x.key === r.key);
          return before && (before.met !== r.met || (before.detail ?? "") !== (r.detail ?? "")) ? [`${r.label}: ${r.met ? "now met" : "now outstanding"}${r.detail ? `. ${r.detail}` : ""}`] : [];
        }) : []),
      ].filter(Boolean) as string[];
      d.store.mutate(() => { auth.pullRequestNodeId ||= fresh.pullRequestNodeId; });
      if (reasons.length) refuse("stale", "GitHub changed since you authorized this merge. Check the new facts and authorize again.", reasons);
      if (!fresh.ready) refuse("refused", "Not every requirement is met on GitHub.", fresh.requirements.filter(r => !r.met).map(r => r.detail ? `${r.label}: ${r.detail}` : r.label));
      if (auth.pullRequestNodeId !== fresh.pullRequestNodeId) refuse("stale", "This is not the pull request you authorized.", ["GitHub reports another pull request at this number."]);

      // a credential GitHub will not issue stops here, before anything is journalled or sent
      try { await d.svc.broker.token(t.scope("merge")); } catch (e) {
        const reason = scrubSecrets(e instanceof Error ? e.message : String(e), known());
        refuse("refused", `GitHub would not give Studio a credential to merge: ${reason}`, [reason]);
      }
      const op = journal({ key: `merge:${auth.id}`, kind: "merge", initiativeId, deliveryId: t.delivery.id, bindingId: t.binding.id, githubRepositoryId: t.repoId,
        pullRequestNumber: t.number, pullRequestNodeId: fresh.pullRequestNodeId, headSha: fresh.headSha, baseBranch: fresh.baseBranch, baseSha: fresh.baseSha,
        method, mode, authorizationId: auth.id, actor: by });
      d.store.mutate(() => { auth.state = "used"; });
      emit("github.merge.requested", initiativeId, { key: op.key, authorizationId: auth.id, deliveryId: op.deliveryId, number: t.number, head: op.headSha, mode, method }, by);

      if (mode === "direct") {
        let response: Response | undefined;
        try {
          response = await d.svc.broker.asInstallation(t.scope("merge"), `${t.api}/pulls/${t.number}/merge`, { method: "PUT", body: { sha: fresh.headSha, merge_method: method } });
        } catch { response = undefined; }
        const body = response ? await response.json().catch(() => undefined) as any : undefined;
        if (response?.ok && body?.merged === true && isSha(body.sha)) {
          settle(op, "merged", { mergeCommitSha: body.sha, detail: "Merged." });
          await afterMerge(t, op);
        } else if (response && response.status < 500 && !response.ok) {
          const why: Record<number, string> = { 405: "GitHub would not merge it", 409: "The head moved on GitHub before the merge, so nothing was merged", 403: "GitHub refused the App", 422: "GitHub refused the request" };
          settle(op, "rejected", { detail: `${why[response.status] ?? `GitHub refused (HTTP ${response.status})`}: ${message(body, "no reason given")}` });
        } else await reconcile(op).catch(() => undefined);
      } else {
        let response: Response | undefined;
        try {
          response = await d.svc.broker.graphql(t.scope("merge"), `mutation($id: ID!, $head: GitObjectID!) {
  enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) { mergeQueueEntry { id state position headCommit { oid } } } }`,
          { id: fresh.pullRequestNodeId, head: fresh.headSha });
        } catch { response = undefined; }
        const body = response?.ok ? await response.json().catch(() => undefined) as any : undefined;
        const entry = body?.data?.enqueuePullRequest?.mergeQueueEntry;
        if (entry) {
          settle(op, "queued", { queue: { entryId: entry.id, state: typeof entry.state === "string" ? entry.state.toLowerCase() : undefined, position: entry.position,
            mergeGroupSha: isSha(entry.headCommit?.oid) ? entry.headCommit.oid : undefined }, detail: "Added to the merge queue." });
        } else if (response && (response.ok ? Array.isArray(body?.errors) : response.status < 500)) {
          settle(op, "rejected", { detail: `GitHub would not add it to the merge queue: ${message(body, `HTTP ${response.status}`)}` });
        } else await reconcile(op).catch(() => undefined);
      }
      return { operation: op, entry: panel(initiativeId).pullRequests.find(p => p.deliveryId === t.delivery.id) };
    });
  }

  /** Every operation sent and not settled (after a restart, and on the poll): settled from GitHub. */
  async function reconcileAll() {
    let settled = 0;
    for (const op of Object.values(s().githubMerges).filter(op => op.state === "requested" || op.state === "queued")) {
      try {
        const t = target(op.initiativeId, op.deliveryId);
        await serial(lockKey(t), () => reconcile(op));
        if (op.state !== "requested" && op.state !== "queued") settled++;
      } catch { /* the binding is unusable now; the panel says why */ }
    }
    return settled;
  }

  function start(intervalMs: number) {
    stop();
    if (!(intervalMs > 0)) return;
    let busy = false;
    timer = setInterval(() => { if (busy) return; busy = true; void reconcileAll().catch(() => undefined).finally(() => { busy = false; }); }, intervalMs);
    timer.unref();
  }
  function stop() { if (timer) clearInterval(timer); timer = undefined; }

  // ───────── the ready panel (read model: no GitHub call) ─────────

  function panel(initiativeId: string, actor?: MergeActor) {
    const st = s();
    const canAct = !actor || MAY_AUTHORIZE.has(actor.role);
    const pullRequests: MergePanelEntry[] = pullRequestDeliveries(st, initiativeId).map(delivery => {
      const pr = delivery.pullRequest!;
      const deliveredHead = delivery.ref?.split("@")[1];
      const base = { deliveryId: delivery.id, repository: `${pr.owner}/${pr.repository}`, number: pr.number!, ...(pr.url && { url: pr.url }), deliveredHead };
      if (pr.via !== "app" || !pr.bindingId) {
        return { ...base, supported: false, note: "Studio merges only pull requests it delivered through the GitHub App. Merge this one on GitHub.", pullState: "open", draft: true,
          permissions: { merge: false, readyForReview: false } };
      }
      const binding = st.repositoryBindings[pr.bindingId];
      const installation = binding && st.githubInstallations[`${binding.connectionId}:${binding.installationId}`];
      const pull = binding ? st.githubPullRequests[pullId(binding.host, binding.githubRepositoryId, pr.number!)] : undefined;
      const unusable = !binding ? "The repository is no longer bound in Studio." : binding.state !== "bound" ? binding.reason ?? "The repository's GitHub binding is not active."
        : st.githubApps[binding.connectionId]?.state !== "active" ? "The GitHub connection was revoked." : installation?.state !== "active" ? installation?.detail ?? "The GitHub App installation is not active." : undefined;
      const mine = (kind: GitHubMergeOperation["kind"]) => Object.values(st.githubMerges).filter(op => op.kind === kind && op.deliveryId === delivery.id)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
      const mergeOp = mine("merge"), readyOp = mine("ready-for-review");
      const lastAuth = Object.values(st.githubMergeAuthorizations).filter(a => a.deliveryId === delivery.id).sort((a, b) => a.authorizedAt.localeCompare(b.authorizedAt)).at(-1);
      const facts = pull?.mergeability;
      const stale = facts && pull && pull.headSha !== facts.headSha ? [`The head moved from ${short(facts.headSha)} to ${short(pull.headSha)} on GitHub after Studio last checked.`]
        : facts && pull && pull.baseRef && pull.baseRef !== facts.baseBranch ? [`The target changed from ${facts.baseBranch} to ${pull.baseRef} on GitHub after Studio last checked.`] : undefined;
      const missingMerge = installation ? grantWords(installation.permissions, "merge") : "", missingReady = installation ? grantWords(installation.permissions, "ready-for-review") : "";
      const permissionDetail = [missingMerge && `Merging needs ${missingMerge}.`, missingReady && `Marking ready for review needs ${missingReady}.`].filter(Boolean).join(" ");
      const summaryOf = (sha?: string) => { if (!sha || !binding) return undefined; const sum = summarize(st.githubCi[ciId(binding.host, binding.githubRepositoryId, sha)]); return { state: sum.state, total: sum.total, failing: sum.failing }; };
      return {
        ...base, supported: !unusable, ...(unusable && { note: `${unusable} Studio cannot merge it now; use GitHub.` }),
        head: pull?.headSha ?? deliveredHead, pullState: pull?.state ?? "open", draft: pull?.draft ?? true,
        ...(facts && { facts }), ...(stale && { stale }),
        permissions: { merge: !!installation && !missingMerge, readyForReview: !!installation && !missingReady, ...(permissionDetail && { detail: `${permissionDetail} Grant it on GitHub, then refresh the connection.` }) },
        ...(mergeOp && { merge: mergeOp }), ...(readyOp && { readyForReview: readyOp }),
        ...(lastAuth && (lastAuth.state === "stale" || lastAuth.state === "refused") && (!mergeOp || mergeOp.createdAt < lastAuth.authorizedAt) &&
          { unused: { id: lastAuth.id, actor: lastAuth.actor, state: lastAuth.state, reasons: lastAuth.reasons, authorizedAt: lastAuth.authorizedAt, headSha: lastAuth.headSha } }),
        ...(mergeOp?.mergeCommitSha && { postMerge: summaryOf(mergeOp.mergeCommitSha) }),
        ...(mergeOp?.state === "queued" && mergeOp.queue?.mergeGroupSha && { mergeGroup: summaryOf(mergeOp.queue.mergeGroupSha) }),
      } as MergePanelEntry;
    });
    return { canAct, ...(!canAct && { note: "Only an approver can merge or mark a pull request ready for review." }), pullRequests };
  }

  return { panel, recheck, markReady, merge, reconcile, reconcileAll, read: (initiativeId: string, deliveryId: string) => read(target(initiativeId, deliveryId)), start, stop };
}
export type GitHubMerge = ReturnType<typeof createGitHubMerge>;
