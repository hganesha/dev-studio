import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { GITHUB_WEBHOOK_EVENTS, type DeliveryRecord, type GitHubCheckEntry, type GitHubCiRecord, type GitHubWebhookDelivery, type GitHubWebhookEvent,
  type GitHubWebhookFacts, type RepositoryBinding } from "../contracts/index.ts";
import { nowIso } from "../common/canonical.ts";
import type { OperationalStore } from "../persistence/store.ts";
import type { EventLedger } from "../evidence-ledger/ledger.ts";
import { scrubSecrets, type SecretStore } from "../persistence/secrets.ts";
import { GitHubAccessError, type Fetcher } from "./broker.ts";
import { missingPermissions, PERMISSION_WORDS, DELIVERY_PERMISSIONS, REQUIRED_PERMISSIONS, type GitHubOperationKind } from "./permissions.ts";
import { WEBHOOK_SECRET, type GitHubService } from "./service.ts";
import { logExcerpt, redact } from "./redact.ts";
import { checkRunEntry, checkSuiteEntry, ciAttention, ciId, ciRecord, DELIVERY_PREFIX, deliveryCi, deliverySource, isSha, mergeChecks, mergePullRequest,
  mergeReview, pullId, pullRequestDeliveries, pullRequestFacts, reviewEntry, statusEntry, summarize, workflowRunEntry, type CiSummary } from "./ci-model.ts";

/**
 * wave2-B1: CI and review visibility (docs/github-integration-plan.md §4 "Observe CI independently of the coding harness", §6,
 * Phase 3). Two ways in, one state:
 *
 * - the signed webhook inbox: the HMAC over the raw body is checked against each candidate connection's webhook secret before
 *   anything is believed; each delivery is stored by its delivery ID before it is processed (a replay is a no-op), with only
 *   normalized, redacted facts, never the raw payload;
 * - polling through the App, for controllers with no public address or deliveries that never came. Polling alone is a
 *   complete mode: it reads the pull request, check runs and suites, commit statuses, workflow runs and reviews.
 *
 * Both produce the same entries and merge them by what they describe (ci-model.ts), so arrival order never matters, and CI is
 * kept by repository and exact head SHA: a run for an older head stays history and never colours the current one.
 */

export const WEBHOOK_BODY_LIMIT = 5 * 1024 * 1024;
const DELIVERY_ID = /^[A-Za-z0-9-]{1,100}$/;
const INBOX_LIMIT = 5000;
const INBOX_MAX_AGE_MS = 30 * 24 * 3600_000;

/** `X-Hub-Signature-256` over the raw body, compared in constant time. */
export function verifySignature(body: Buffer, header: unknown, secret: string): boolean {
  if (typeof header !== "string" || !/^sha256=[0-9a-f]{64}$/i.test(header)) return false;
  const given = Buffer.from(header.slice(7), "hex");
  const expected = createHmac("sha256", secret).update(body).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export interface WebhookRequest { headers: Record<string, string | string[] | undefined>; body: Buffer }
export interface WebhookReply { status: number; body: Record<string, unknown> }

export interface GitHubCiDeps {
  store: OperationalStore; ledger: EventLedger; secrets: SecretStore; svc: GitHubService;
  /** fixture HTTP in tests; GitHub's REST API otherwise (used for legacy-token polling only; App reads go through the broker) */
  fetcher?: Fetcher;
  /** The server token, for legacy-token deliveries, when polling with it is allowed (DEVSTUDIO_GITHUB_TOKEN_CI_POLLING=1). */
  legacyToken?: () => string | undefined;
  legacyPolling?: boolean;
  now?: () => number;
}

type Read = (operation: GitHubOperationKind, path: string) => Promise<Response | undefined>;
interface Reader { host: string; githubRepositoryId: number; api: string; read: Read; download?: (path: string) => Promise<string | undefined>; binding?: RepositoryBinding }

export function createGitHubCi(d: GitHubCiDeps) {
  const s = () => d.store.state;
  const now = d.now ?? Date.now;
  const fetcher = d.fetcher ?? fetch;
  const legacyPolling = !!d.legacyPolling;
  const health = new Map<string, { rejected: number; lastRejectedAt?: string; lastPingAt?: string }>();
  let lastRejectedEvent = 0, lastPollAt: string | undefined, pollIntervalMs = 0, timer: NodeJS.Timeout | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  /** Every value that must never be kept: stored secrets and the installation tokens this process held. */
  const known = () => { let stored: string[] = []; try { stored = d.secrets.values(); } catch { /* no key: nothing stored to scrub */ } return [...stored, ...d.svc.broker.secrets()]; };
  const redactWith = (values: string[]) => (text: string) => redact(text, values, 600);
  const healthOf = (id: string) => { let h = health.get(id); if (!h) health.set(id, h = { rejected: 0 }); return h; };

  // ───────── the narrow ingress: signature, then inbox ─────────

  function receive(req: WebhookRequest, opts: { process?: boolean } = {}): WebhookReply {
    const header = (name: string) => { const v = req.headers[name]; return Array.isArray(v) ? v[0] : v; };
    const event = header("x-github-event"), deliveryId = header("x-github-delivery");
    if (!event || !deliveryId || !DELIVERY_ID.test(deliveryId)) return { status: 400, body: { error: "This is not a GitHub webhook delivery." } };
    if (req.body.length > WEBHOOK_BODY_LIMIT) return { status: 413, body: { error: "The delivery is larger than Studio accepts." } };
    // the signature comes first: nothing about an unsigned or wrongly signed request is believed, stored or answered in detail
    const target = header("x-github-hook-installation-target-id");
    const connection = Object.values(s().githubApps).filter(app => app.state === "active" && (!target || String(app.appId) === target)).find(app => {
      let secret: string | undefined;
      try { secret = d.secrets.read({ kind: "connection", id: app.id }, WEBHOOK_SECRET); } catch { secret = undefined; }
      return !!secret && verifySignature(req.body, header("x-hub-signature-256"), secret);
    });
    if (!connection) {
      for (const app of Object.values(s().githubApps).filter(a => a.state === "active")) Object.assign(healthOf(app.id), { rejected: healthOf(app.id).rejected + 1, lastRejectedAt: nowIso() });
      // one event a minute at most, so a flood of bad requests cannot fill the ledger
      if (now() - lastRejectedEvent > 60_000) {
        lastRejectedEvent = now();
        d.ledger.emitEvent({ eventType: "github.webhook.rejected", initiativeId: "-", payload: { event: event.slice(0, 40), reason: "signature" } });
      }
      return { status: 401, body: { error: "The signature does not match." } };
    }
    if (event === "ping") { healthOf(connection.id).lastPingAt = nowIso(); return { status: 200, body: { ok: true } }; }
    if (!(GITHUB_WEBHOOK_EVENTS as readonly string[]).includes(event)) return { status: 202, body: { ignored: "Studio does not use this event." } };
    let payload: any;
    try { payload = JSON.parse(req.body.toString("utf8")); } catch { return { status: 400, body: { error: "The delivery is not JSON." } }; }
    if (!payload || typeof payload !== "object") return { status: 400, body: { error: "The delivery is not a JSON object." } };
    const bodyDigest = createHash("sha256").update(req.body).digest("hex");
    const existing = s().githubWebhookInbox[deliveryId];
    if (existing && existing.state === "failed" && existing.bodyDigest === bodyDigest) {
      // a redelivery of one that failed while processing (a transient error) is tried again; the facts were stored the first time
      d.store.mutate(() => { existing.replays = (existing.replays ?? 0) + 1; existing.state = "received"; });
      if (opts.process !== false) void drain();
      return { status: 202, body: { retried: true } };
    }
    if (existing) {
      d.store.mutate(() => {
        existing.replays = (existing.replays ?? 0) + 1;
        if (existing.bodyDigest !== bodyDigest) existing.detail = "GitHub sent this delivery again with a different body; Studio kept the first one.";
      });
      return { status: 200, body: { duplicate: true } };
    }
    const host = connection.host;
    const normalized = normalize(event as GitHubWebhookEvent, payload, host, redactWith(known()));
    const at = nowIso();
    const entry: GitHubWebhookDelivery = { deliveryId, connectionId: connection.id, event: event as GitHubWebhookEvent, ...(normalized.action && { action: normalized.action }),
      ...(normalized.installationId && { installationId: normalized.installationId }), ...(normalized.githubRepositoryId && { githubRepositoryId: normalized.githubRepositoryId }),
      bodyDigest, receivedAt: at, describedAt: normalized.describedAt ?? at, state: "received", facts: normalized.facts };
    // stored (and flushed) before GitHub hears back, so a crash after this line loses nothing and a replay is a no-op
    d.store.mutate(st => { st.githubWebhookInbox[deliveryId] = entry; prune(st.githubWebhookInbox); });
    if (opts.process !== false) void drain();
    return { status: 202, body: { accepted: true } };
  }

  function prune(inbox: Record<string, GitHubWebhookDelivery>) {
    const entries = Object.values(inbox);
    const old = new Date(now() - INBOX_MAX_AGE_MS).toISOString();
    for (const e of entries) if (e.state !== "received" && e.receivedAt < old) delete inbox[e.deliveryId];
    const left = Object.values(inbox).filter(e => e.state !== "received").sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    for (const e of left.slice(0, Math.max(0, Object.keys(inbox).length - INBOX_LIMIT))) delete inbox[e.deliveryId];
  }

  /** What a delivery says, in Studio's terms. Only these facts are stored. */
  function normalize(event: GitHubWebhookEvent, payload: any, host: string, redactText: (t: string) => string) {
    const action = typeof payload.action === "string" ? payload.action.slice(0, 60) : undefined;
    const installationId = Number.isSafeInteger(payload.installation?.id) ? payload.installation.id as number : undefined;
    const githubRepositoryId = Number.isSafeInteger(payload.repository?.id) ? payload.repository.id as number : undefined;
    const facts: GitHubWebhookFacts = { host };
    let describedAt: string | undefined;
    const branch = (...names: unknown[]) => names.filter((n): n is string => typeof n === "string" && n.length <= 255);
    const pulls = (list: unknown) => Array.isArray(list) ? list.map((p: any) => p?.number).filter((n: unknown): n is number => Number.isSafeInteger(n)) : [];
    if (event === "check_run") {
      const entry = checkRunEntry(payload.check_run, redactText);
      if (entry && isSha(payload.check_run?.head_sha)) Object.assign(facts, { headSha: payload.check_run.head_sha, checks: [entry],
        branches: branch(payload.check_run.check_suite?.head_branch), pullRequests: pulls(payload.check_run.pull_requests) });
      describedAt = entry?.describedAt;
    } else if (event === "check_suite") {
      const entry = checkSuiteEntry(payload.check_suite);
      if (entry && isSha(payload.check_suite?.head_sha)) Object.assign(facts, { headSha: payload.check_suite.head_sha, checks: [entry],
        branches: branch(payload.check_suite.head_branch), pullRequests: pulls(payload.check_suite.pull_requests) });
      describedAt = entry?.describedAt;
    } else if (event === "status") {
      const entry = statusEntry(payload, redactText);
      if (entry && isSha(payload.sha)) Object.assign(facts, { headSha: payload.sha, checks: [entry],
        branches: branch(...(Array.isArray(payload.branches) ? payload.branches.slice(0, 20).map((b: any) => b?.name) : [])) });
      describedAt = entry?.describedAt;
    } else if (event === "workflow_run") {
      const entry = workflowRunEntry(payload.workflow_run);
      if (entry && isSha(payload.workflow_run?.head_sha)) Object.assign(facts, { headSha: payload.workflow_run.head_sha, checks: [entry],
        branches: branch(payload.workflow_run.head_branch), pullRequests: pulls(payload.workflow_run.pull_requests) });
      describedAt = entry?.describedAt;
    } else if (event === "pull_request" || event === "pull_request_review") {
      const pr = githubRepositoryId ? pullRequestFacts(payload.pull_request, host, githubRepositoryId) : undefined;
      if (pr) { facts.pullRequest = pr; describedAt = pr.describedAt; facts.branches = branch(pr.headRef); }
      if (event === "pull_request_review" && pr) {
        const review = reviewEntry(payload.review);
        if (review) { facts.review = { ...review, pullRequest: pr.number }; describedAt = review.submittedAt > (describedAt ?? "") ? review.submittedAt : describedAt; }
      }
    } else {
      facts.installation = { change: action ?? event, ...(Array.isArray(payload.repositories_added) && { repositoriesAdded: payload.repositories_added.length }),
        ...(Array.isArray(payload.repositories_removed) && { repositoriesRemoved: payload.repositories_removed.length }) };
    }
    return { action, installationId, githubRepositoryId, describedAt, facts };
  }

  // ───────── the worker ─────────

  /** Process every stored delivery not yet processed, in the order of what they describe. One run at a time. */
  function drain(): Promise<void> {
    const run = queue.then(async () => {
      const pending = Object.values(s().githubWebhookInbox).filter(e => e.state === "received")
        .sort((a, b) => a.describedAt.localeCompare(b.describedAt) || a.receivedAt.localeCompare(b.receivedAt));
      for (const entry of pending) {
        let outcome: { state: GitHubWebhookDelivery["state"]; detail?: string };
        try { outcome = await apply(entry); }
        catch (e) { outcome = { state: "failed", detail: scrubSecrets(e instanceof Error ? e.message : String(e), known()).slice(0, 300) }; }
        d.store.mutate(() => Object.assign(entry, outcome, { processedAt: nowIso() }));
      }
    });
    queue = run.catch(() => undefined);
    return run;
  }

  const bindingOf = (connectionId: string, installationId: number | undefined, githubRepositoryId: number | undefined) =>
    Object.values(s().repositoryBindings).find(b => b.connectionId === connectionId && b.installationId === installationId && b.githubRepositoryId === githubRepositoryId && b.state !== "revoked");

  /** Whether a head is one Studio delivered or a Studio pull request has had: CI for anything else is not kept. */
  function studioHead(host: string, githubRepositoryId: number, sha: string, branches: string[] = []) {
    if (branches.some(b => b.startsWith(DELIVERY_PREFIX))) return true;
    if (Object.values(s().githubPullRequests).some(p => p.host === host && p.githubRepositoryId === githubRepositoryId && p.heads.some(h => h.sha === sha))) return true;
    // wave3-B1: a Studio merge's merge-group commit (while queued) and its merge commit (post-merge CI) are tracked too
    if (Object.values(s().githubMerges ?? {}).some(op => op.githubRepositoryId === githubRepositoryId && (op.mergeCommitSha === sha || op.queue?.mergeGroupSha === sha))) return true;
    return Object.values(s().deliveries).some(dl => dl.pullRequest && dl.ref?.endsWith(`@${sha}`)) ||
      Object.values(s().batches).some(b => b.validatedHead === sha || b.acceptedHead === sha);
  }

  async function apply(entry: GitHubWebhookDelivery): Promise<{ state: GitHubWebhookDelivery["state"]; detail?: string }> {
    const installation = entry.installationId ? s().githubInstallations[`${entry.connectionId}:${entry.installationId}`] : undefined;
    if (entry.facts.installation) {
      if (!installation) return { state: "ignored", detail: "This installation is not connected in Studio." };
      // the event says something changed; GitHub's API says what is true now (wave 1's reconciliation, bindings included)
      const after = await d.svc.verifyInstallation(entry.connectionId, entry.installationId);
      return { state: "processed", detail: `The installation is ${after.state}.` };
    }
    if (!installation) return { state: "ignored", detail: "This installation is not connected in Studio." };
    const binding = bindingOf(entry.connectionId, entry.installationId, entry.githubRepositoryId);
    if (!binding) return { state: "ignored", detail: "The repository is not bound in Studio." };
    const { facts } = entry;
    const host = binding.host, repoId = binding.githubRepositoryId, at = nowIso();
    const touched = new Set<string>();
    if (facts.pullRequest) {
      const pr = facts.pullRequest;
      const known = s().githubPullRequests[pullId(host, repoId, pr.number)];
      if (!known && !pr.headRef?.startsWith(DELIVERY_PREFIX)) return { state: "ignored", detail: "Not a Studio pull request." };
      d.store.mutate(st => { mergePullRequest(st, { ...pr, host, githubRepositoryId: repoId }, at); });
      if (facts.review) {
        const review = facts.review;
        d.store.mutate(st => { const record = ciRecord(st, host, repoId, review.headSha, at); if (mergeReview(record, review)) { record.updatedAt = at; record.seen.webhookAt = at; } });
        touched.add(ciId(host, repoId, review.headSha));
      }
    }
    if (facts.checks?.length && facts.headSha) {
      if (!studioHead(host, repoId, facts.headSha, facts.branches)) return { state: "ignored", detail: "Not a Studio delivery." };
      const sha = facts.headSha;
      d.store.mutate(st => { const record = ciRecord(st, host, repoId, sha, at); mergeChecks(record, facts.checks!); record.updatedAt = at; record.seen.webhookAt = at; });
      touched.add(ciId(host, repoId, sha));
    }
    for (const id of touched) { await enrich(id); report(id); }
    return { state: "processed" };
  }

  // ───────── reading GitHub (polling, and log excerpts) ─────────

  /** How to read one bound repository through the App: per-operation tokens, each only if the installation grants it. */
  function appReader(binding: RepositoryBinding): Reader | undefined {
    const app = s().githubApps[binding.connectionId];
    const installation = s().githubInstallations[`${binding.connectionId}:${binding.installationId}`];
    if (!app || app.state !== "active" || !installation || installation.state !== "active" || binding.state !== "bound") return undefined;
    const scope = (operation: GitHubOperationKind) => ({ connectionId: app.id, installationId: binding.installationId, operation, repositoryIds: [binding.githubRepositoryId] });
    const read: Read = (operation, path) => d.svc.broker.asInstallation(scope(operation), path);
    return { host: binding.host, githubRepositoryId: binding.githubRepositoryId, api: `/repos/${encodeURIComponent(binding.owner)}/${encodeURIComponent(binding.name)}`, read, binding,
      download: path => d.svc.broker.download(scope("actions"), path) };
  }

  function legacyReader(delivery: DeliveryRecord, githubRepositoryId: number): Reader | undefined {
    const token = d.legacyToken?.();
    const pr = delivery.pullRequest;
    if (!token || !pr) return undefined;
    const read: Read = async (_operation, path) => fetcher(`https://api.github.com${path}`, { redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2026-03-10" } });
    return { host: "github.com", githubRepositoryId, api: `/repos/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repository)}`, read };
  }

  async function list(read: Read, operation: GitHubOperationKind, path: string, field?: string): Promise<any[]> {
    const out: any[] = [];
    for (let page = 1; page <= 5; page++) {
      const response = await read(operation, `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      if (!response?.ok) break;
      const data = await response.json() as any;
      const batch = (field ? data?.[field] : data) ?? [];
      if (!Array.isArray(batch)) break;
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  /** One pull-request delivery: its pull request, and the checks, statuses, workflow runs and reviews of its current head. */
  async function pollDelivery(delivery: DeliveryRecord): Promise<{ polled: boolean; note?: string }> {
    const source = deliverySource(s(), delivery, legacyPolling);
    const pr = delivery.pullRequest!;
    if (!source.tracked) return { polled: false, note: source.note };
    let reader: Reader | undefined;
    const binding = pr.bindingId ? s().repositoryBindings[pr.bindingId] : undefined;
    if (source.via === "app") reader = binding && appReader(binding);
    else {
      let repoId = pr.githubRepositoryId;
      if (!repoId) {
        const probe = legacyReader(delivery, 0);
        const response = probe && await probe.read("read", probe.api).catch(() => undefined);
        repoId = response?.ok ? (await response.json() as { id?: number }).id : undefined;
        // GitHub's numeric ID is the repository's identity; kept on the delivery so its CI can be found again
        if (repoId && Number.isSafeInteger(repoId)) d.store.mutate(() => { pr.githubRepositoryId = repoId; });
      }
      reader = repoId ? legacyReader(delivery, repoId) : undefined;
    }
    if (!reader) return { polled: false, note: source.note ?? "Studio cannot read this repository from GitHub now." };
    const { host, githubRepositoryId: repoId, api } = reader;
    const visible = source.visibility;
    const denied: string[] = [];
    // one read that GitHub refuses (a permission taken away since the last check) hides that result only
    const read: Read = async (operation, path) => {
      try { return await reader!.read(operation, path); }
      catch (e) {
        if (e instanceof GitHubAccessError && e.status !== 404) { denied.push(operation); return undefined; }
        throw e;
      }
    };
    try {
      const at = nowIso();
      const pull = visible.reviews ? await read("reviews", `${api}/pulls/${pr.number}`) : undefined;
      if (pull?.ok) {
        const facts = pullRequestFacts(await pull.json(), host, repoId);
        if (facts) d.store.mutate(st => { mergePullRequest(st, facts, at); });
      }
      const current = s().githubPullRequests[pullId(host, repoId, pr.number!)];
      const head = current?.headSha ?? delivery.ref?.split("@")[1];
      if (!head || !isSha(head)) return { polled: false, note: "Studio does not know this delivery's head." };
      const redactText = redactWith(known());
      const entries: GitHubCheckEntry[] = [];
      if (visible.checks) {
        entries.push(...(await list(read, "checks", `${api}/commits/${head}/check-runs`, "check_runs")).flatMap(r => checkRunEntry(r, redactText) ?? []));
        entries.push(...(await list(read, "checks", `${api}/commits/${head}/check-suites`, "check_suites")).flatMap(r => checkSuiteEntry(r) ?? []));
      }
      if (visible.statuses) entries.push(...(await list(read, "statuses", `${api}/commits/${head}/statuses`)).flatMap(r => statusEntry(r, redactText) ?? []));
      if (visible.actions) entries.push(...(await list(read, "actions", `${api}/actions/runs?head_sha=${head}`, "workflow_runs")).flatMap(r => workflowRunEntry(r) ?? []));
      const reviews = visible.reviews ? (await list(read, "reviews", `${api}/pulls/${pr.number}/reviews`)).flatMap(r => reviewEntry(r) ?? []) : [];
      const base = current?.baseRef ?? pr.base;
      const rules = base ? await read("read", `${api}/rules/branches/${encodeURIComponent(base)}`) : undefined;
      const required = rules?.ok ? requiredChecksOf(await rules.json()) : undefined;
      d.store.mutate(st => {
        const record = ciRecord(st, host, repoId, head, at);
        mergeChecks(record, entries);
        Object.assign(record, { updatedAt: at, seen: { ...record.seen, pollAt: at } });
        for (const review of reviews) { const forHead = ciRecord(st, host, repoId, review.headSha, at); mergeReview(forHead, review); }
        const pullRecord = st.githubPullRequests[pullId(host, repoId, pr.number!)];
        if (pullRecord && required) pullRecord.requiredChecks = required;
      });
      lastPollAt = at;
      const id = ciId(host, repoId, head);
      await enrich(id, reader);
      report(id);
      if (denied.length && binding) await d.svc.verifyInstallation(binding.connectionId, binding.installationId).catch(() => undefined);
      return { polled: true, ...(denied.length && { note: `GitHub refused ${[...new Set(denied)].join(", ")}; the installation was checked again.` }) };
    } catch (e) {
      // a credential GitHub will not issue (the App was uninstalled or suspended): reconcile the installation, as wave 1 does
      if (e instanceof GitHubAccessError && binding) await d.svc.verifyInstallation(binding.connectionId, binding.installationId).catch(() => undefined);
      return { polled: false, note: scrubSecrets(e instanceof Error ? e.message : String(e), known()) };
    }
  }

  /** A failed GitHub Actions job's log, read once in the controller, cut to its failing lines and redacted. */
  async function enrich(id: string, given?: Reader) {
    const record = s().githubCi[id];
    if (!record) return;
    const binding = Object.values(s().repositoryBindings).find(b => b.host === record.host && b.githubRepositoryId === record.githubRepositoryId && b.state === "bound");
    const reader = given ?? (binding && appReader(binding));
    const installation = binding && s().githubInstallations[`${binding.connectionId}:${binding.installationId}`];
    if (!reader?.download || !installation || missingPermissions(installation.permissions, { actions: "read" }).length) return;
    const failed = Object.values(record.checks).filter(c => c.kind === "check-run" && c.producer === "github-actions" && (c.state === "failed" || c.state === "timed-out") && !c.logChecked && c.id);
    for (const check of failed.slice(0, 5)) {
      let log: string | undefined;
      try { log = await reader.download(`${reader.api}/actions/jobs/${check.id}/logs`); } catch { log = undefined; }
      const excerpt = log ? logExcerpt(log, known()) : undefined;
      d.store.mutate(() => Object.assign(check, { logChecked: true }, excerpt && { excerpt }));
    }
  }

  /** Each finished result for a delivered head is recorded once, as `delivery.ci.completed`, in the task's own events. */
  function report(id: string) {
    const record = s().githubCi[id];
    if (!record) return;
    const result = summarize(record).state;
    if ((result !== "passing" && result !== "failing") || record.reported === result) return;
    for (const delivery of Object.values(s().deliveries).filter(dl => dl.strategy === "pull-request" && dl.outcome === "created")) {
      const ci = deliveryCi(s(), delivery, legacyPolling);
      if (!ci.source.tracked || ci.record?.id !== id) continue;
      const initiativeId = delivery.batchId ? s().batches[delivery.batchId]?.initiativeId : undefined;
      if (!initiativeId) continue;
      d.store.mutate(() => { record.reported = result; });
      d.ledger.emitEvent({ eventType: "delivery.ci.completed", initiativeId, payload: { deliveryId: delivery.id, batchId: delivery.batchId, head: record.headSha,
        result, failing: ci.summary.failing, pullRequest: { number: delivery.pullRequest!.number, url: delivery.pullRequest!.url } } });
      return;
    }
  }

  /** Every tracked draft that is still open (or not yet seen), polled once. */
  async function pollAll() {
    let polled = 0;
    for (const initiativeId of new Set(Object.values(s().batches).map(b => b.initiativeId))) {
      for (const delivery of pullRequestDeliveries(s(), initiativeId)) {
        const ci = deliveryCi(s(), delivery, legacyPolling);
        if (!ci.source.tracked || ci.pull && ci.pull.state !== "open") continue;
        if ((await pollDelivery(delivery)).polled) polled++;
      }
    }
    return polled;
  }

  async function pollInitiative(initiativeId: string) {
    const out: { deliveryId: string; polled: boolean; note?: string }[] = [];
    for (const delivery of pullRequestDeliveries(s(), initiativeId)) out.push({ deliveryId: delivery.id, ...await pollDelivery(delivery) });
    return out;
  }

  function start(intervalMs: number) {
    stop();
    if (!(intervalMs > 0)) return;
    pollIntervalMs = intervalMs;
    // a poll that takes longer than the interval is not overlapped by the next one
    let polling = false;
    timer = setInterval(() => {
      if (polling) return;
      polling = true;
      void pollAll().catch(() => undefined).finally(() => { polling = false; });
    }, intervalMs);
    timer.unref();
  }
  function stop() { if (timer) clearInterval(timer); timer = undefined; pollIntervalMs = 0; }

  // ───────── read models ─────────

  /** The Deliver tab's timeline: one entry per repository a task delivered a draft pull request to. */
  function timeline(initiativeId: string): CiTimelineEntry[] {
    const st = s();
    return pullRequestDeliveries(st, initiativeId).map(delivery => {
      const pr = delivery.pullRequest!;
      const ci = deliveryCi(st, delivery, legacyPolling);
      const branch = delivery.ref?.split("@")[0];
      const journal = (kind: string) => Object.values(st.githubOperations).find(op => op.kind === kind && op.branch === branch && op.head === ci.deliveredHead && op.state === "succeeded");
      const repoId = ci.source.tracked ? ci.source.githubRepositoryId ?? pr.githubRepositoryId : undefined;
      const earlier = (ci.pull?.heads ?? []).filter(h => h.sha !== ci.head).map(h => {
        const sum = summarize(repoId ? st.githubCi[ciId(ci.source.tracked ? ci.source.host : "github.com", repoId, h.sha)] : undefined);
        return { sha: h.sha, at: h.at, state: sum.state, total: sum.total, failing: sum.failing };
      });
      return {
        deliveryId: delivery.id, batchId: delivery.batchId, repository: `${pr.owner}/${pr.repository}`, via: pr.via ?? (pr.personalGitHub ? "personal-github" : "legacy-token"),
        number: pr.number, url: pr.url, branch, base: ci.pull?.baseRef ?? pr.base, deliveredHead: ci.deliveredHead, head: ci.head, headMoved: ci.headMoved,
        pullState: ci.pull?.state ?? "open", draft: ci.pull?.draft ?? true,
        pushedAt: journal("push")?.updatedAt ?? delivery.createdAt, openedAt: journal("pull-request.create")?.updatedAt ?? delivery.createdAt,
        tracked: ci.source.tracked, ...(ci.source.note && { note: ci.source.note }),
        ...(ci.source.tracked && { visibility: ci.source.visibility }),
        summary: ci.summary, requiredChecks: ci.pull?.requiredChecks, seen: ci.record?.seen ?? {}, earlier,
      };
    });
  }

  /** Repository detail: what the binding's installation grants against what Studio asks for, and the default branch's required checks. */
  const rulesCache = new Map<string, { at: number; checks?: string[]; note?: string }>();
  async function bindingDetail(bindingId: string) {
    const binding = s().repositoryBindings[bindingId];
    if (!binding) throw new GitHubAccessError("Unknown binding", 404);
    const installation = s().githubInstallations[`${binding.connectionId}:${binding.installationId}`];
    const granted = installation?.permissions ?? {};
    const permissions = Object.entries(REQUIRED_PERMISSIONS).map(([name, level]) => ({ name, label: PERMISSION_WORDS[name] ?? name, needs: level, granted: granted[name] ?? null,
      ok: missingPermissions(granted, { [name]: level }).length === 0, for: name in DELIVERY_PERMISSIONS ? "delivery" : "ci" }));
    const branch = binding.defaultBranch;
    let rules = rulesCache.get(bindingId);
    if (!rules || now() - rules.at > 60_000) {
      const reader = appReader(binding);
      try {
        const response = reader && await reader.read("read", `${reader.api}/rules/branches/${encodeURIComponent(branch)}`);
        rules = response?.ok ? { at: now(), checks: requiredChecksOf(await response.json()) } : { at: now(), note: reader ? "GitHub did not report this branch's rules." : "The binding cannot be read from GitHub now." };
      } catch { rules = { at: now(), note: "GitHub did not report this branch's rules." }; }
      rulesCache.set(bindingId, rules);
    }
    return { bindingId, repositoryId: binding.repositoryId, state: binding.state, installation: installation ? { state: installation.state, account: installation.account.login, verifiedAt: installation.verifiedAt } : null,
      permissions, branch, requiredChecks: rules.checks ?? null, ...(rules.note && { rulesNote: rules.note }) };
  }

  /** Event health for Settings → Connections: what arrived, what was refused, and polling. */
  function healthView() {
    const inbox = Object.values(s().githubWebhookInbox);
    return Object.fromEntries(Object.values(s().githubApps).map(app => {
      const mine = inbox.filter(e => e.connectionId === app.id);
      const count = (state: GitHubWebhookDelivery["state"]) => mine.filter(e => e.state === state).length;
      let secretSet = false;
      try { secretSet = d.secrets.list({ kind: "connection", id: app.id }).some(e => e.name === WEBHOOK_SECRET); } catch { secretSet = false; }
      const h = healthOf(app.id);
      return [app.id, { secretSet, received: mine.length, processed: count("processed"), ignored: count("ignored"), failed: count("failed"), waiting: count("received"),
        lastDeliveryAt: mine.map(e => e.receivedAt).sort().at(-1) ?? null, rejected: h.rejected, lastRejectedAt: h.lastRejectedAt ?? null, lastPingAt: h.lastPingAt ?? null,
        polling: { intervalMs: pollIntervalMs, lastPollAt: lastPollAt ?? null } }];
    }));
  }

  return { receive, drain, pollDelivery, pollAll, pollInitiative, start, stop, timeline, bindingDetail, health: healthView, attention: (initiativeId: string) => ciAttention(s(), initiativeId, legacyPolling), legacyPolling };
}
export type GitHubCi = ReturnType<typeof createGitHubCi>;

export interface CiTimelineEntry {
  deliveryId: string; batchId?: string; repository: string; via: string; number?: number; url?: string; branch?: string; base?: string;
  deliveredHead?: string; head?: string; headMoved: boolean; pullState: "open" | "closed" | "merged"; draft: boolean; pushedAt: string; openedAt: string;
  tracked: boolean; note?: string; visibility?: Record<"checks" | "statuses" | "actions" | "reviews", boolean>;
  summary: CiSummary; requiredChecks?: string[]; seen: GitHubCiRecord["seen"];
  earlier: { sha: string; at: string; state: CiSummary["state"]; total: number; failing: string[] }[];
}

/** The required status checks GitHub's rules endpoint reports for a branch. */
function requiredChecksOf(rules: unknown): string[] {
  if (!Array.isArray(rules)) return [];
  return [...new Set(rules.flatMap((rule: any) => rule?.type === "required_status_checks" && Array.isArray(rule.parameters?.required_status_checks)
    ? rule.parameters.required_status_checks.map((c: any) => typeof c?.context === "string" ? c.context.slice(0, 200) : undefined).filter(Boolean) : []))] as string[];
}
