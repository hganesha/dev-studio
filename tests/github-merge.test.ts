import { DATA } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import Fastify from "fastify";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { MergeRefusal } from "../packages/github-app/merge.ts";
import { attentionList } from "../packages/workflow-runtime/summary.ts";
import type { GitHubMergeability } from "../packages/contracts/index.ts";
import { ALICE, connectedStudio, deliveredDraft, PRODUCER_IDS, type GitHubFixture } from "./github-fixture.ts";

// wave3-B1 (docs/github-integration-plan.md §5 "Merge policy", Phase 5): governed merge and merge queue against the fixture HTTP
// and Git transports. Readiness is GitHub's view on the exact head; an approver authorizes one merge bound to what they saw;
// Studio reads GitHub again before sending, journals before sending, and reconciles a lost answer by reading. Nothing reaches GitHub.

const APPROVER = { id: "ada", role: "approver" };
const ACTIONS = PRODUCER_IDS["github-actions"];
/** main requires `test` from GitHub Actions and one approving review. */
const RULES = (...extra: object[]) => [
  { type: "required_status_checks", parameters: { required_status_checks: [{ context: "test", integration_id: ACTIONS }] } },
  { type: "pull_request", parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true } }, ...extra];

/** A delivered pull request on acme/widgets: `test` passed on its head (from GitHub Actions) and reviewer-b approved that head. */
async function delivered(name: string, opts: { rules?: object[]; draft?: boolean; check?: boolean } = {}) {
  const studio = await connectedStudio(join(DATA, name));
  const draft = await deliveredDraft(studio.p, studio.connection.id, `Merge ${name}`);
  const { fx } = studio;
  fx.ci.rules.set("101:main", opts.rules ?? RULES());
  if (opts.check !== false) fx.checkRun(101, { head_sha: draft.head, name: "test", conclusion: "success", branch: draft.branch });
  fx.clock.now += 1000;
  fx.review(101, draft.number, { user: "reviewer-b", state: "APPROVED", commit_id: draft.head });
  if (!opts.draft) fx.pulls.find(x => x.number === draft.number)!.draft = false;
  return { ...studio, ...draft, m: studio.p.githubMerge, pull: () => fx.pulls.find(x => x.number === draft.number)! };
}

/** What an approver sends: exactly the facts the ready panel showed. */
const authorization = (deliveryId: string, f: GitHubMergeability, over: Record<string, unknown> = {}) => ({ deliveryId, headSha: f.headSha, baseBranch: f.baseBranch,
  baseSha: f.baseSha, method: f.methods[0], mode: f.mode, policyRevision: f.policyRevision, pullRequestNodeId: f.pullRequestNodeId, ...over });
const facts = (m: any, initiativeId: string) => m.panel(initiativeId).pullRequests[0].facts as GitHubMergeability;
const outstanding = (f: GitHubMergeability) => f.requirements.filter(r => !r.met).map(r => r.key);
const minted = (fx: GitHubFixture, permissions: object, from = 0) => fx.mintRequests.slice(from).filter(r => isDeepStrictEqual(r.permissions, permissions));
const events = (p: any, type: string) => p.ledger.query({}).filter((e: any) => e.eventType === type);

async function refused(promise: Promise<unknown>, pattern?: RegExp) {
  try { await promise; } catch (e) {
    assert.ok(e instanceof MergeRefusal, `expected a refusal, got ${e}`);
    if (pattern) assert.match([e.message, ...e.reasons].join(" | "), pattern);
    return e;
  }
  return assert.fail("the merge was not refused");
}

test("an approver marks the draft ready, then merges it once on the exact head; the merge commit comes from GitHub", { timeout: 120_000 }, async () => {
  const { fx, p, m, initiative, delivery, batch, head, number, pull } = await delivered("merge-direct", { draft: true });
  let [entry] = m.panel(initiative.id).pullRequests;
  assert.equal(entry.supported, true);
  assert.equal(entry.facts, undefined, "the panel shows nothing it has not read from GitHub");
  await m.recheck(initiative.id);
  [entry] = m.panel(initiative.id).pullRequests;
  assert.equal(entry.facts!.headSha, head);
  assert.equal(entry.facts!.baseSha, await fx.refOf(101, "main"));
  assert.deepEqual([entry.facts!.mode, entry.facts!.methods], ["direct", ["merge", "squash", "rebase"]]);
  assert.deepEqual(outstanding(entry.facts!), ["ready-for-review", "mergeable"], "a draft cannot merge, and GitHub says so too");
  await refused(m.merge(initiative.id, authorization(delivery.id, entry.facts!), APPROVER), /still a draft/);
  assert.equal(fx.merges.length, 0);

  // marking ready is its own audited action, with its own credential for this repository and nothing else
  const before = fx.mintRequests.length;
  const { operation: ready } = await m.markReady(initiative.id, { deliveryId: delivery.id, headSha: head }, APPROVER);
  assert.equal(ready.state, "done");
  assert.equal(pull().draft, false);
  assert.deepEqual(minted(fx, { metadata: "read", pull_requests: "write" }, before).map(r => r.repository_ids), [[101]]);
  assert.equal(events(p, "github.pull-request.ready").length, 1);
  assert.equal(events(p, "github.pull-request.ready")[0].actor?.identity, "ada");

  [entry] = m.panel(initiative.id).pullRequests;
  assert.equal(entry.facts!.ready, true, JSON.stringify(entry.facts!.requirements));
  assert.equal(batch.state, "published");
  const { operation } = await m.merge(initiative.id, authorization(delivery.id, entry.facts!), APPROVER);
  assert.equal(operation.state, "merged");
  assert.ok(pull().mergeCommitSha);
  assert.equal(operation.mergeCommitSha, pull().mergeCommitSha, "the merge commit is GitHub's");
  assert.equal(await fx.refOf(101, "main"), pull().mergeCommitSha);
  assert.deepEqual(fx.merges, [{ number, sha: head, method: "merge", outcome: "merged" }], "one request, guarded by the approved head");
  assert.deepEqual(minted(fx, { metadata: "read", contents: "write" }, before).map(r => r.repository_ids), [[101]], "merge is minted for one repository, for merging alone");
  const auth = p.store.state.githubMergeAuthorizations[operation.authorizationId!];
  assert.deepEqual([auth.state, auth.actor, auth.role, auth.githubRepositoryId, auth.pullRequestNodeId, auth.headSha, auth.baseBranch, auth.method, auth.mode],
    ["used", "ada", "approver", 101, pull().node_id, head, "main", "merge", "direct"]);
  // the authorization refused while it was a draft is recorded too, apart from the one that was used
  assert.deepEqual(["github.merge.authorized", "github.merge.refused", "github.merge.requested", "github.merge.merged"].map(type => events(p, type).length), [2, 1, 1, 1]);

  // nothing more is sent for this pull request
  await refused(m.merge(initiative.id, authorization(delivery.id, entry.facts!), APPROVER), /already merged/);
  assert.equal(fx.merges.length, 1);

  // post-merge CI on the actual merge commit is tracked as another check
  p.githubCi.receive(fx.webhook("check_run", fx.checkRun(101, { head_sha: pull().mergeCommitSha!, name: "test", conclusion: "success", branch: "main" })));
  await p.githubCi.drain();
  [entry] = m.panel(initiative.id).pullRequests;
  assert.deepEqual([entry.pullState, entry.merge?.state, entry.postMerge], ["merged", "merged", { state: "passing", total: 1, failing: [] }]);
});

test("cannot merge with a stale approval: a review that changed after authorizing, an approval of an earlier commit, the App's own approval", { timeout: 120_000 }, async () => {
  const { fx, p, m, initiative, delivery, head, branch, number } = await delivered("merge-stale-approval");
  await m.recheck(initiative.id);
  const seen = facts(m, initiative.id);
  assert.equal(seen.ready, true);
  // after the approver looked, the reviewer asks for changes
  fx.clock.now += 1000;
  fx.review(101, number, { user: "reviewer-b", state: "CHANGES_REQUESTED", commit_id: head });
  const refusal = await refused(m.merge(initiative.id, authorization(delivery.id, seen), APPROVER), /1 approving review on this commit: now outstanding/);
  assert.equal(fx.merges.length, 0);
  assert.equal(p.store.state.githubMergeAuthorizations[refusal.entry!.unused!.id].state, "stale");
  assert.ok(refusal.entry!.facts, "the refusal carries the new facts");

  // a new commit: the earlier approval no longer counts, and Studio's own App can never supply the approval
  const moved = await fx.commitOnGitHub(101, branch, "more.txt", "more");
  fx.checkRun(101, { head_sha: moved, name: "test", conclusion: "success", branch });
  fx.clock.now += 1000;
  fx.review(101, number, { user: "reviewer-c", state: "APPROVED", commit_id: head });
  fx.review(101, number, { user: "devstudio-test[bot]", state: "APPROVED", commit_id: moved });
  await m.recheck(initiative.id);
  const now = facts(m, initiative.id);
  assert.equal(now.headSha, moved);
  const reviews = now.requirements.find(r => r.key === "reviews")!;
  assert.equal(reviews.met, false);
  for (const words of [/reviewer-c approved an earlier commit/, /Studio's own GitHub App cannot approve/, /reviewer-b asked for changes/]) assert.match(reviews.detail!, words);
  await refused(m.merge(initiative.id, authorization(delivery.id, now), APPROVER), /Not every requirement is met/);
  assert.equal(fx.merges.length, 0);
  assert.equal(events(p, "github.merge.requested").length, 0);
});

test("cannot merge when a required check is missing: Studio's own verification does not count", { timeout: 120_000 }, async () => {
  const both = [{ context: "test", integration_id: ACTIONS }, { context: "lint", integration_id: ACTIONS }];
  const { fx, m, initiative, delivery, batch, head } = await delivered("merge-missing-check",
    { rules: [{ type: "required_status_checks", parameters: { required_status_checks: both } }] });
  assert.equal(batch.state, "published", "Studio verified this head");
  // a commit status of the same name does not stand in for the check the rules expect from GitHub Actions
  fx.status(101, { sha: head, context: "lint", state: "success" });
  await m.recheck(initiative.id);
  const f = facts(m, initiative.id);
  assert.deepEqual(outstanding(f), ["check:lint"]);
  assert.equal(f.requirements.find(r => r.key === "check:lint")!.detail, "GitHub has no result for it on this commit yet.");
  await refused(m.merge(initiative.id, authorization(delivery.id, f), APPROVER), /Check “lint” passed on this commit/);
  assert.equal(fx.merges.length, 0);
});

test("cannot merge when a required check comes from the wrong producer, even when GitHub's own summary says clean", { timeout: 120_000 }, async () => {
  const { fx, m, initiative, delivery, head, branch } = await delivered("merge-wrong-producer", { check: false });
  fx.checkRun(101, { head_sha: head, name: "test", conclusion: "success", branch, app: "impostor" });
  // classic branch protection names its producer too
  fx.protection.set("101:main", { required_status_checks: { enforcement_level: "everyone", checks: [{ context: "build", app_id: PRODUCER_IDS["external-ci"] }] } });
  fx.checkRun(101, { head_sha: head, name: "build", conclusion: "success", branch });
  await m.recheck(initiative.id);
  const f = facts(m, initiative.id);
  assert.equal(f.mergeableState, "clean");
  assert.deepEqual(outstanding(f), ["check:build", "check:test"]);
  assert.match(f.requirements.find(r => r.key === "check:test")!.detail!, /reported by impostor, not by the app the rules expect/);
  assert.match(f.requirements.find(r => r.key === "check:build")!.detail!, /reported by github-actions, not by the app the rules expect/);
  await refused(m.merge(initiative.id, authorization(delivery.id, f), APPROVER), /Not every requirement is met/);
  assert.equal(fx.merges.length, 0);
});

test("cannot merge when the head changed after authorizing; the panel says what changed, and the new head merges once authorized again", { timeout: 120_000 }, async () => {
  const { fx, p, m, initiative, delivery, branch, number } = await delivered("merge-head-changed");
  await m.recheck(initiative.id);
  const seen = facts(m, initiative.id);
  const moved = await fx.commitOnGitHub(101, branch, "late.txt", "pushed after review");
  fx.checkRun(101, { head_sha: moved, name: "test", conclusion: "success", branch });
  fx.clock.now += 1000;
  fx.review(101, number, { user: "reviewer-b", state: "APPROVED", commit_id: moved });
  // the webhook says the head moved: the panel shows its facts are stale before anyone rechecks
  fx.touchPull(number);
  p.githubCi.receive(fx.webhook("pull_request", await fx.pullPayload(number, "synchronize")));
  await p.githubCi.drain();
  assert.match(m.panel(initiative.id).pullRequests[0].stale![0], new RegExp(`^The head moved from ${seen.headSha.slice(0, 8)} to ${moved.slice(0, 8)}`));

  await refused(m.merge(initiative.id, authorization(delivery.id, seen), APPROVER), new RegExp(`The head moved from ${seen.headSha.slice(0, 8)} to ${moved.slice(0, 8)}`));
  assert.equal(fx.merges.length, 0);
  const [entry] = m.panel(initiative.id).pullRequests;
  assert.equal(entry.stale, undefined, "the refusal read GitHub again, so the facts are current");
  assert.equal(entry.unused?.state, "stale");
  assert.match(entry.facts!.changed!.join(" "), /The head moved/);

  const { operation } = await m.merge(initiative.id, authorization(delivery.id, entry.facts!), APPROVER);
  assert.equal(operation.state, "merged");
  assert.deepEqual(fx.merges.map(x => x.sha), [moved]);
});

test("cannot merge when the base moved after authorizing", { timeout: 120_000 }, async () => {
  const { fx, m, initiative, delivery } = await delivered("merge-base-moved");
  await m.recheck(initiative.id);
  const seen = facts(m, initiative.id);
  const base = await fx.commitOnGitHub(101, "main", "other.txt", "someone else's change");
  await refused(m.merge(initiative.id, authorization(delivery.id, seen), APPROVER), new RegExp(`main moved from ${seen.baseSha.slice(0, 8)} to ${base.slice(0, 8)}`));
  assert.equal(fx.merges.length, 0);
  assert.match(facts(m, initiative.id).changed!.join(" "), /main moved/);
  // a rule change makes an authorization stale too
  fx.ci.rules.set("101:main", RULES({ type: "required_linear_history" }));
  const now = facts(m, initiative.id);
  await refused(m.merge(initiative.id, authorization(delivery.id, now, { method: "squash" }), APPROVER), /main's rules changed/);
  assert.equal(fx.merges.length, 0);
});

test("a viewer or an operator cannot merge or mark ready; an approver can", { timeout: 120_000 }, async () => {
  const { fx, p, m, initiative, delivery, head } = await delivered("merge-roles", { draft: true });
  const token = (name: string) => createHash("sha256").update(`merge ${name}`).digest("hex");
  const as = (name: string) => ({ authorization: `Bearer ${token(name)}` });
  const app = Fastify();
  installAccess(app, parseCredentials(["viewer", "operator", "approver"].map(role => ({ id: role, role, token: token(role) })), "https://studio.test"));
  await registerRoutes(app, p);
  const url = `/api/initiatives/${initiative.id}/merge`;
  try {
    assert.equal((await app.inject({ method: "POST", url: `${url}/recheck`, headers: as("viewer"), payload: {} })).statusCode, 403);
    assert.equal((await app.inject({ method: "POST", url: `${url}/recheck`, headers: as("operator"), payload: {} })).statusCode, 200, "rechecking is a read");
    const panel = (await app.inject({ url, headers: as("operator") })).json();
    assert.deepEqual([panel.canAct, panel.note], [false, "Only an approver can merge or mark a pull request ready for review."]);
    for (const who of ["viewer", "operator"]) {
      assert.equal((await app.inject({ method: "POST", url: `${url}/ready-for-review`, headers: as(who), payload: { deliveryId: delivery.id, headSha: head } })).statusCode, 403, who);
    }
    assert.equal((await app.inject({ method: "POST", url: `${url}/ready-for-review`, headers: as("approver"), payload: { deliveryId: delivery.id, headSha: head } })).statusCode, 200);
    await m.recheck(initiative.id);
    const body = authorization(delivery.id, facts(m, initiative.id));
    for (const who of ["viewer", "operator"]) assert.equal((await app.inject({ method: "POST", url, headers: as(who), payload: body })).statusCode, 403, who);
    // the service refuses an operator however it is reached
    await assert.rejects(m.merge(initiative.id, body, { id: "olivia", role: "operator" }), (e: any) => e.status === 403 && /Only an approver/.test(e.message));
    assert.equal(fx.merges.length, 0);
    assert.equal(Object.keys(p.store.state.githubMergeAuthorizations).length, 0, "nothing was authorized");

    const merged = await app.inject({ method: "POST", url, headers: as("approver"), payload: body });
    assert.equal(merged.statusCode, 200, merged.body);
    assert.equal(merged.json().operation.state, "merged");
    assert.equal(merged.json().operation.actor, "approver");
    assert.equal((await app.inject({ url, headers: as("approver") })).json().canAct, true);
    // a refusal says why, with the new facts
    const again = await app.inject({ method: "POST", url, headers: as("approver"), payload: body });
    assert.equal(again.statusCode, 409);
    assert.deepEqual([again.json().error, again.json().pullRequest.merge.state], ["It is already merged.", "merged"]);
    assert.equal(fx.merges.length, 1);
  } finally { await app.close(); }
});

test("a queue-required pull request joins the merge queue and is merged only after its merge-group checks pass", { timeout: 120_000 }, async () => {
  const { fx, p, m, initiative, delivery, head, number, pull } = await delivered("merge-queue", { rules: RULES({ type: "merge_queue", parameters: { merge_method: "SQUASH" } }) });
  await m.recheck(initiative.id);
  const f = facts(m, initiative.id);
  assert.deepEqual([f.mode, f.methods, f.ready], ["queue", ["squash"], true]);
  await refused(m.merge(initiative.id, authorization(delivery.id, f, { mode: "direct" }), APPROVER), /The rules now require the merge queue/);

  const { operation } = await m.merge(initiative.id, authorization(delivery.id, f), APPROVER);
  assert.equal(operation.state, "queued");
  assert.deepEqual(fx.enqueues, [{ number, expectedHeadOid: head, outcome: "queued" }], "enqueued with the approved head as the expected head");
  assert.equal(fx.merges.length, 0, "the queue merges; Studio sends no merge of its own");
  const group = operation.queue!.mergeGroupSha!;
  assert.match(group, /^[0-9a-f]{40}$/);

  // the merge group's checks run; until they pass GitHub does not merge, and Studio reports queued, not merged
  const run = fx.checkRun(101, { head_sha: group, name: "test", status: "in_progress" });
  assert.equal(await fx.finishQueue(number), undefined);
  await m.recheck(initiative.id);
  let [entry] = m.panel(initiative.id).pullRequests;
  assert.deepEqual([entry.merge?.state, entry.merge?.mergeCommitSha, entry.mergeGroup?.state], ["queued", undefined, "pending"]);
  fx.checkRun(101, { head_sha: group, name: "test", conclusion: "success", id: run.check_run.id });
  const mergeCommit = await fx.finishQueue(number);
  assert.ok(mergeCommit);
  await m.recheck(initiative.id);
  [entry] = m.panel(initiative.id).pullRequests;
  assert.deepEqual([entry.merge?.state, entry.merge?.mergeCommitSha, entry.pullState], ["merged", mergeCommit, "merged"]);
  assert.equal(pull().mergeCommitSha, mergeCommit);
  for (const type of ["github.merge.queued", "github.merge.merged"]) assert.equal(events(p, type).length, 1, type);
  assert.equal(fx.enqueues.length, 1);
});

test("a lost answer after a merge reconciles to the same outcome on restart, without a second request", { timeout: 120_000 }, async () => {
  const { fx, p, m, open, initiative, delivery, pull } = await delivered("merge-lost");
  await m.recheck(initiative.id);
  const body = authorization(delivery.id, facts(m, initiative.id));
  fx.faults.lostMergeReply = true;
  const { operation } = await m.merge(initiative.id, body, APPROVER);
  assert.equal(operation.state, "requested", "GitHub merged, but Studio never heard back and cannot read GitHub: the outcome is unknown");
  assert.equal(fx.merges.length, 1);
  assert.equal(pull().merged, true);

  p.stopHeartbeat();
  fx.faults.offline = false;
  const restarted = await open();
  assert.equal(await restarted.mergesReconciled, 1);
  const after = restarted.store.state.githubMerges[operation.key];
  assert.deepEqual([after.state, after.mergeCommitSha], ["merged", pull().mergeCommitSha]);
  assert.equal(fx.merges.length, 1, "reconciled by reading GitHub, never by sending again");
  await refused(restarted.githubMerge.merge(initiative.id, body, APPROVER), /already merged/);
  assert.equal(fx.merges.length, 1);
  assert.equal(events(restarted, "github.merge.merged").length, 1);
  restarted.stopHeartbeat();
});

test("a lost answer after joining the merge queue reconciles to queued on restart, and is not enqueued again", { timeout: 120_000 }, async () => {
  const { fx, p, m, open, initiative, delivery, number } = await delivered("merge-queue-lost", { rules: RULES({ type: "merge_queue", parameters: { merge_method: "MERGE" } }) });
  await m.recheck(initiative.id);
  const body = authorization(delivery.id, facts(m, initiative.id));
  fx.faults.lostEnqueueReply = true;
  const { operation } = await m.merge(initiative.id, body, APPROVER);
  assert.equal(operation.state, "requested");
  p.stopHeartbeat();
  fx.faults.offline = false;
  const restarted = await open();
  await restarted.mergesReconciled;
  const after = restarted.store.state.githubMerges[operation.key];
  assert.equal(after.state, "queued");
  assert.equal(after.queue?.mergeGroupSha, fx.queue.get(number)!.mergeGroupSha);
  await refused(restarted.githubMerge.merge(initiative.id, body, APPROVER), /already with GitHub/);
  assert.equal(fx.enqueues.length, 1, "never enqueued twice");
  restarted.stopHeartbeat();
});

test("an installation without Contents write keeps everything else, and the panel names the grant merging needs", { timeout: 120_000 }, async () => {
  const { fx, p, m, connection, initiative, delivery, head } = await delivered("merge-no-contents", { draft: true });
  fx.installations.get(77)!.permissions = { metadata: "read", pull_requests: "write", actions: "read", checks: "read", statuses: "read" };
  await p.github.refresh(connection.id, ALICE);
  const before = fx.mintRequests.length;
  await m.recheck(initiative.id);
  let [entry] = m.panel(initiative.id).pullRequests;
  assert.deepEqual([entry.permissions.merge, entry.permissions.readyForReview], [false, true]);
  assert.match(entry.permissions.detail!, /^Merging needs Contents write\./);
  const permission = entry.facts!.requirements.find(r => r.key === "permission")!;
  assert.equal(permission.met, false);
  assert.match(permission.detail!, /Merging needs Contents write on the GitHub App installation/);
  // marking ready and seeing CI still work
  assert.equal((await m.markReady(initiative.id, { deliveryId: delivery.id, headSha: head }, APPROVER)).operation.state, "done");
  assert.equal((await p.githubCi.pollInitiative(initiative.id))[0].polled, true);
  [entry] = m.panel(initiative.id).pullRequests;
  assert.deepEqual(outstanding(entry.facts!), ["permission"]);
  await refused(m.merge(initiative.id, authorization(delivery.id, entry.facts!), APPROVER), /Studio's GitHub App may merge here/);
  assert.equal(fx.merges.length, 0);
  assert.equal(minted(fx, { metadata: "read", contents: "write" }, before).length, 0, "no merge credential was asked for");
});

// ───────── review fixes ─────────

test("a merge GitHub accepted but answered with a 502 stays requested until GitHub shows it merged, and is never sent twice", { timeout: 120_000 }, async () => {
  const { fx, p, m, initiative, delivery, number, pull } = await delivered("merge-slow");
  await m.recheck(initiative.id);
  fx.faults.slowMerge = true;
  const { operation } = await m.merge(initiative.id, authorization(delivery.id, facts(m, initiative.id)), APPROVER);
  assert.equal(operation.state, "requested", "GitHub does not show it merged yet, but it may still be: not rejected");
  assert.match(operation.detail ?? "", /will not send it twice/);
  await m.reconcileAll();
  assert.equal(p.store.state.githubMerges[operation.key].state, "requested");
  await fx.finishMerge(number);
  await m.reconcileAll();
  const after = p.store.state.githubMerges[operation.key];
  assert.deepEqual([after.state, after.mergeCommitSha], ["merged", pull().mergeCommitSha]);
  assert.deepEqual(fx.merges.map(x => x.outcome), ["accepted"], "one request");
  assert.equal(events(p, "github.merge.merged").length, 1);
  p.stopHeartbeat();
});

test("an unknown merge outcome is rejected once the grace period passes with the pull request still open; the rejection needs a person until GitHub merges it", { timeout: 120_000 }, async () => {
  const { fx, p, m, initiative, delivery, number } = await delivered("merge-slow-gives-up");
  const rejections = () => attentionList({ state: p.store.state, readiness: (id: string) => p.engine.readiness(id), interactions: () => [] })
    .filter(a => a.kind === "merge-rejected");
  await m.recheck(initiative.id);
  fx.faults.slowMerge = true;
  const { operation } = await m.merge(initiative.id, authorization(delivery.id, facts(m, initiative.id)), APPROVER);
  assert.equal(operation.state, "requested");
  p.store.mutate(st => { st.githubMerges[operation.key].createdAt = new Date(Date.now() - 11 * 60_000).toISOString(); });
  await m.reconcileAll();
  assert.equal(p.store.state.githubMerges[operation.key].state, "rejected");
  assert.equal(fx.merges.length, 1);
  // the rejection is an attention item that opens Deliver for the delivery's batch
  const [item] = rejections();
  assert.match(item.text, new RegExp(`^GitHub did not merge the pull request .*#${number}: GitHub has not merged it`));
  assert.equal(item.batchId, p.store.state.deliveries[delivery.id].batchId);
  assert.match(item.link, /\/deliver\?batch=/);
  // GitHub finishes the merge it accepted: once Studio sees the pull request merged, the item clears
  await fx.finishMerge(number);
  await m.recheck(initiative.id);
  assert.deepEqual(rejections(), []);
  p.stopHeartbeat();
});

test("an authorization is checked against the requirements the approver saw, even after someone else rechecked", { timeout: 120_000 }, async () => {
  const { fx, p, m, initiative, delivery, head, number } = await delivered("merge-seen", { rules: RULES().map((r: any) => r.type === "pull_request"
    ? { ...r, parameters: { ...r.parameters, required_approving_review_count: 1 } } : r) });
  await m.recheck(initiative.id);
  const shown = facts(m, initiative.id);
  fx.clock.now += 1000;
  fx.review(101, number, { user: "reviewer-c", state: "APPROVED", commit_id: head });
  await m.recheck(initiative.id); // an operator rechecks; still enough approvals, but not the ones the approver saw
  const body = { ...authorization(delivery.id, shown), requirements: shown.requirements.map(r => ({ key: r.key, met: r.met, detail: r.detail })) };
  await refused(m.merge(initiative.id, body, APPROVER), /reviewer-c/);
  assert.equal(fx.merges.length, 0);
  p.stopHeartbeat();
});

test("every applicable pull request rule counts: the strictest approval count wins", { timeout: 120_000 }, async () => {
  const { fx, p, m, initiative } = await delivered("merge-two-rulesets", {
    rules: [...RULES(), { type: "pull_request", parameters: { required_approving_review_count: 2 } }] });
  await m.recheck(initiative.id);
  const reviews = facts(m, initiative.id).requirements.find(r => r.key === "reviews")!;
  assert.equal(reviews.met, false, "two approvals are needed and only one was given");
  assert.match(reviews.label, /2 approving reviews/);
  void fx;
  p.stopHeartbeat();
});
