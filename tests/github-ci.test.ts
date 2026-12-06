import { DATA } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { attentionList } from "../packages/workflow-runtime/summary.ts";
import { logExcerpt, redact } from "../packages/github-app/redact.ts";
import { checkRunEntry, summarize } from "../packages/github-app/ci-model.ts";
import { ALICE, DELIVERY_ONLY, WEBHOOK_VALUE, connectedStudio, deliveredDraft, filesContaining } from "./github-fixture.ts";

// wave2-B1 (docs/github-integration-plan.md §4 "Observe CI", Phase 3): CI and reviews by repository and exact head, through
// webhooks or polling alone, against the fixture HTTP and Git transports. Nothing here reaches GitHub.

const attention = (p: any) => attentionList({ state: p.store.state, readiness: (id: string) => p.engine.readiness(id), interactions: () => [] });
/** The parts of a timeline that describe GitHub's state (not when or how Studio learned it). */
const described = (entry: any) => { const { seen, ...rest } = entry; return rest; };

test("a head that moved: CI for the old head stays history and never colours the current one", { timeout: 120_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "ci-head-moved"));
  const { initiative, head, branch, number } = await deliveredDraft(p, connection.id);
  p.githubCi.receive(fx.webhook("pull_request", await fx.pullPayload(number, "opened")));
  p.githubCi.receive(fx.webhook("check_run", fx.checkRun(101, { head_sha: head, name: "test", conclusion: "failure", branch })));
  await p.githubCi.drain();
  let [entry] = p.githubCi.timeline(initiative.id);
  assert.deepEqual([entry.head, entry.summary.state, entry.summary.failing], [head, "failing", ["test"]]);
  const items = attention(p).filter(a => a.kind === "ci-failed");
  assert.equal(items.length, 1, "failing CI on a delivered draft needs a person, even though the task is finished");
  assert.equal(items[0].text, "CI is failing on the draft pull request for acme/widgets: test");
  assert.match(items[0].link, new RegExp(`^#/work/${initiative.id}/deliver\\?batch=`));
  assert.equal(p.ledger.query({}).filter(e => e.eventType === "delivery.ci.completed").length, 1, "the finished result is recorded once");

  // someone pushes to the draft's branch on GitHub; then the old head's re-run result arrives late
  const moved = await fx.commitOnGitHub(101, branch, "fix.txt", "a fix pushed on GitHub");
  fx.touchPull(number);
  p.githubCi.receive(fx.webhook("pull_request", await fx.pullPayload(number, "synchronize")));
  p.githubCi.receive(fx.webhook("check_run", fx.checkRun(101, { head_sha: head, name: "lint", conclusion: "failure", branch })));
  p.githubCi.receive(fx.webhook("check_run", fx.checkRun(101, { head_sha: moved, name: "test", status: "in_progress", branch })));
  await p.githubCi.drain();
  [entry] = p.githubCi.timeline(initiative.id);
  assert.equal(entry.head, moved);
  assert.equal(entry.deliveredHead, head);
  assert.equal(entry.headMoved, true);
  assert.deepEqual([entry.summary.state, entry.summary.failing, entry.summary.pending], ["pending", [], 1], "only the new head's checks count");
  assert.deepEqual(entry.earlier.map(e => [e.sha, e.state, e.failing]), [[head, "failing", ["lint", "test"]]], "the old head keeps its own history");
  assert.equal(attention(p).filter(a => a.kind === "ci-failed").length, 0, "an old head's failure raises nothing");
});

test("polling alone reaches the same state as webhooks: pull request, check runs and suites, statuses, workflow runs, reviews and log excerpts", { timeout: 180_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "ci-polling"));
  const { initiative, head, branch, number } = await deliveredDraft(p, connection.id);
  fx.ci.rules.set("101:main", [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "test" }, { context: "ci/external" }] } }]);
  const token = fx.issued.at(-1)!;
  // what happens on GitHub, each change described by the webhook GitHub would send
  const deliveries: [string, object][] = [];
  const pr = await fx.pullPayload(number, "opened");
  deliveries.push(["pull_request", pr]);
  deliveries.push(["check_suite", fx.checkSuite(101, { head_sha: head, app: "external-ci", branch })]);
  const test1 = fx.checkRun(101, { head_sha: head, name: "test", conclusion: "failure", branch, output: { title: "1 failing", summary: "expected 2, got 3" } });
  fx.ci.logs.set(test1.check_run.id, `2026-12-05T10:00:00.0000000Z Run npm test\n2026-12-05T10:00:01.0000000Z ##[error]AssertionError: expected 2 to equal 3 (token ${token})\nauthorization: Bearer abc.def.ghi\n2026-12-05T10:00:02.0000000Z Done`);
  deliveries.push(["check_run", test1]);
  fx.clock.now += 1000;
  deliveries.push(["check_run", fx.checkRun(101, { head_sha: head, name: "lint", conclusion: "success", branch })]);
  deliveries.push(["status", fx.status(101, { sha: head, context: "ci/external", state: "pending", branch })]);
  fx.clock.now += 1000;
  deliveries.push(["status", fx.status(101, { sha: head, context: "ci/external", state: "success", branch })]);
  const wf = fx.workflowRun(101, { head_sha: head, name: "CI", conclusion: "failure", branch });
  deliveries.push(["workflow_run", wf]);
  fx.clock.now += 1000;
  deliveries.push(["workflow_run", fx.workflowRun(101, { id: wf.workflow_run.id, head_sha: head, name: "CI", attempt: 2, conclusion: "failure", branch })]);
  deliveries.push(["workflow_run", fx.workflowRun(101, { head_sha: head, name: "Deploy preview", status: "waiting", branch })]);
  deliveries.push(["pull_request_review", await fx.pullPayload(number, "submitted", fx.review(101, number, { user: "reviewer-a", state: "CHANGES_REQUESTED", commit_id: head }))]);
  fx.clock.now += 1000;
  deliveries.push(["pull_request_review", await fx.pullPayload(number, "submitted", fx.review(101, number, { user: "reviewer-b", state: "APPROVED", commit_id: head }))]);

  // 1. webhooks only, delivered in reverse
  for (const [event, payload] of deliveries.reverse()) assert.equal(p.githubCi.receive(fx.webhook(event, payload)).status, 202);
  await p.githubCi.drain();
  const viaWebhooks = p.githubCi.timeline(initiative.id).map(described);
  const checksViaWebhooks = structuredClone(Object.values(p.store.state.githubCi).find(r => r.headSha === head)!.checks);

  // 2. forget it all, and poll through the App instead (no public address: nothing arrives)
  const callsBefore = fx.calls.length;
  p.store.mutate(st => { st.githubCi = {}; st.githubPullRequests = {}; });
  const [polled] = await p.githubCi.pollInitiative(initiative.id);
  assert.equal(polled.polled, true, polled.note);
  const viaPolling = p.githubCi.timeline(initiative.id).map(described);
  // the rules endpoint is only read when polling; the rest must be the same
  assert.deepEqual(viaPolling[0].requiredChecks, ["test", "ci/external"]);
  assert.deepEqual({ ...viaPolling[0], requiredChecks: undefined }, { ...viaWebhooks[0], requiredChecks: undefined });
  assert.deepEqual(Object.values(p.store.state.githubCi).find(r => r.headSha === head)!.checks, checksViaWebhooks);
  const calls = fx.calls.slice(callsBefore);
  for (const path of ["/pulls/1", "/check-runs", "/check-suites", "/statuses", "/actions/runs", "/pulls/1/reviews", "/rules/branches/main"]) {
    assert.ok(calls.some(c => c.endsWith(path) || c.includes(`${path}`)), `polling read ${path}`);
  }

  const [entry] = viaPolling;
  assert.equal(entry.summary.state, "failing");
  assert.deepEqual(entry.summary.failing, ["test"], "the workflow's own run is not counted twice beside its job's check run");
  assert.deepEqual(entry.summary.waitingOn, ["Deploy preview"], "a run waiting for approval is shown as waiting, not failed");
  assert.deepEqual([entry.summary.passed, entry.summary.total], [2, 4]);
  assert.deepEqual(entry.summary.reviews, { approved: ["reviewer-b"], changesRequested: ["reviewer-a"], commented: 0, dismissed: 0 });
  // the failed job's log was read once, in the controller, without the credential, cut to its error line and redacted
  const failed = entry.summary.checks.find((c: any) => c.name === "test");
  assert.equal(failed.excerpt, "AssertionError: expected 2 to equal 3 (token [secret])");
  assert.ok(fx.ci.logDownloads.length >= 1 && fx.ci.logDownloads.every(d => d.authorization === null));
  for (const value of [token, WEBHOOK_VALUE, "abc.def.ghi"]) assert.deepEqual(filesContaining(p.dataDir, value), []);

  // the token used for each read asked for exactly that read
  const reads = fx.mintRequests.filter(m => m.repository_ids?.[0] === 101).map(m => Object.keys(m.permissions).sort().join("+"));
  for (const need of ["metadata+pull_requests", "checks+metadata", "metadata+statuses", "actions+metadata"]) assert.ok(reads.includes(need), `a token for ${need}`);
});

test("an installation without Checks read keeps delivering, lists what it lacks, and CI says what to grant", { timeout: 120_000 }, async () => {
  const { fx, p, connection, open } = await connectedStudio(join(DATA, "ci-no-checks"), { permissions: DELIVERY_ONLY });
  const installation = p.store.state.githubInstallations[`${connection.id}:77`];
  assert.deepEqual(installation.missingPermissions, ["actions:read", "checks:read", "statuses:read"]);
  assert.equal(installation.state, "active");
  assert.equal(installation.detail, "Delivery works. To see CI here, grant Actions read, Checks read, Commit statuses read on GitHub, then refresh.");
  const { initiative, head, branch } = await deliveredDraft(p, connection.id, "Deliver without CI reads");
  assert.equal(fx.pulls.length, 1, "the draft was opened");

  const mintsBefore = fx.mintRequests.length;
  const [polled] = await p.githubCi.pollInitiative(initiative.id);
  assert.equal(polled.polled, true);
  assert.ok(fx.mintRequests.slice(mintsBefore).every(m => !("checks" in m.permissions) && !("statuses" in m.permissions) && !("actions" in m.permissions)),
    "Studio never asks for a permission the installation does not grant");
  const [entry] = p.githubCi.timeline(initiative.id);
  assert.equal(entry.note, "Not visible: grant Checks read.");
  assert.equal(entry.summary.state, "none");
  // even a webhook could not colour it: GitHub sends no check events without the permission, and nothing raises attention
  assert.equal(attention(p).filter(a => a.kind === "ci-failed").length, 0);
  fx.checkRun(101, { head_sha: head, name: "test", conclusion: "failure", branch });
  assert.equal(p.githubCi.timeline(initiative.id)[0].summary.state, "none");

  // an installation stored before this change (its record says nothing is missing) is compared again when Studio starts
  p.store.mutate(st => { Object.assign(st.githubInstallations[`${connection.id}:77`], { missingPermissions: [], detail: undefined }); });
  const restarted = await open();
  assert.deepEqual(restarted.store.state.githubInstallations[`${connection.id}:77`].missingPermissions, ["actions:read", "checks:read", "statuses:read"]);

  // once the grant is accepted on GitHub, CI becomes visible after a refresh
  fx.install(77, "acme", [101, 102]);
  await restarted.github.refresh(connection.id, ALICE);
  assert.equal(restarted.githubCi.timeline(initiative.id)[0].note, undefined);
  await restarted.githubCi.pollInitiative(initiative.id);
  assert.deepEqual(restarted.githubCi.timeline(initiative.id)[0].summary.failing, ["test"]);
});

test("an uninstalled App found by polling alone is reconciled as removed, as the webhook would", { timeout: 120_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "ci-uninstalled-poll"));
  const { initiative, binding } = await deliveredDraft(p, connection.id);
  fx.uninstall(77);
  p.github.broker.purge({ connectionId: connection.id });
  const [polled] = await p.githubCi.pollInitiative(initiative.id);
  assert.equal(polled.polled, false);
  assert.equal(p.store.state.githubInstallations[`${connection.id}:77`].state, "removed");
  assert.equal(p.store.state.repositoryBindings[binding.id].state, "unavailable");
  assert.equal(p.githubCi.timeline(initiative.id)[0].note, "Not visible: the GitHub App was uninstalled.");
});

test("legacy token and personal GitHub deliveries say CI is not tracked, unless polling with the server token is allowed", { timeout: 120_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "ci-legacy"), { legacyPolling: true });
  const { initiative, delivery, head, branch, number } = await deliveredDraft(p, connection.id);
  // the same pull request, as legacy token delivery and as personal GitHub delivery would have recorded it
  const legacy = { ...delivery, id: "DLV-legacy", pullRequest: { owner: "acme", repository: "widgets", base: "main", number, url: delivery.pullRequest!.url, via: "legacy-token" as const } };
  p.store.mutate(st => { st.deliveries[delivery.id] = legacy as any; st.deliveries[delivery.id].id = delivery.id; });
  fx.checkRun(101, { head_sha: head, name: "test", conclusion: "failure", branch });
  let [entry] = p.githubCi.timeline(initiative.id);
  assert.equal(entry.tracked, true);
  assert.equal(entry.note, "Read with the server token, by polling.");
  const previous = process.env.DEVSTUDIO_GITHUB_TOKEN;
  process.env.DEVSTUDIO_GITHUB_TOKEN = "legacy_fixture_token_not_for_a_live_forge_0001";
  fx.pat(process.env.DEVSTUDIO_GITHUB_TOKEN, [101], { metadata: "read", pull_requests: "read", checks: "read", statuses: "read", actions: "read" });
  try {
    const [polled] = await p.githubCi.pollInitiative(initiative.id);
    assert.equal(polled.polled, true, polled.note);
    [entry] = p.githubCi.timeline(initiative.id);
    assert.deepEqual(entry.summary.failing, ["test"]);
    // the attention list follows the same rule as the timeline: CI polled with the server token raises its failure
    const items = attentionList({ state: p.store.state, readiness: (id: string) => p.engine.readiness(id), interactions: () => [], legacyCiPolling: p.githubCi.legacyPolling });
    assert.deepEqual(items.filter(a => a.kind === "ci-failed").map(a => a.text), ["CI is failing on the draft pull request for acme/widgets: test"]);
  } finally { if (previous === undefined) delete process.env.DEVSTUDIO_GITHUB_TOKEN; else process.env.DEVSTUDIO_GITHUB_TOKEN = previous; }

  p.store.mutate(st => { st.deliveries[delivery.id].pullRequest = { ...legacy.pullRequest, via: "personal-github", personalGitHub: { host: "github.com", account: "me", accountId: 1, repositoryId: 101 } } as any; });
  [entry] = p.githubCi.timeline(initiative.id);
  assert.deepEqual([entry.tracked, entry.note], [false, "CI not tracked for this delivery."]);
  assert.equal(attention(p).filter(a => a.kind === "ci-failed").length, 0, "untracked CI raises nothing");

  const { p: plain, connection: c2 } = await connectedStudio(join(DATA, "ci-legacy-off"));
  const other = await deliveredDraft(plain, c2.id);
  plain.store.mutate(st => { st.deliveries[other.delivery.id].pullRequest = { owner: "acme", repository: "widgets", base: "main", number: other.number, via: "legacy-token" } as any; });
  assert.equal(plain.githubCi.timeline(other.initiative.id)[0].note, "CI not tracked for this delivery.", "polling with the server token is off by default");
});

test("repository detail shows the binding's permissions and the branch's required checks when GitHub reports them", { timeout: 120_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "ci-binding-detail"));
  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  let detail = await p.githubCi.bindingDetail(binding.id);
  assert.deepEqual(detail.requiredChecks, [], "GitHub reports no rules for the branch");
  assert.deepEqual(detail.permissions.map(r => [r.name, r.needs, r.granted, r.ok, r.for]), [
    ["metadata", "read", "read", true, "delivery"], ["contents", "write", "write", true, "delivery"], ["pull_requests", "write", "write", true, "delivery"],
    ["actions", "read", "read", true, "ci"], ["checks", "read", "read", true, "ci"], ["statuses", "read", "read", true, "ci"]]);
  fx.ci.rules.set("101:main", [{ type: "pull_request", parameters: {} }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }] } }]);
  fx.clock.now += 61_000;
  detail = await p.githubCi.bindingDetail(binding.id);
  assert.deepEqual([detail.branch, detail.requiredChecks], ["main", ["build"]]);
});

test("redaction keeps evidence readable and drops anything shaped like a credential", () => {
  const text = "Bearer ok; authorization: Bearer eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxIn0.c2lnbmF0dXJlLXZhbHVl and AKIAABCDEFGHIJKLMNOP, " +
    "https://user:pa55word@example.test/x, api_key: abcd1234, -----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY----- github_pat_11ABCDEFG0123456789_abcdefghijklmnop";
  const out = redact(text, ["known-value-1234"]);
  for (const leaked of ["eyJhbGci", "AKIAABCDEFGHIJKLMNOP", "pa55word", "abcd1234", "MIIE", "github_pat_11"]) assert.ok(!out.includes(leaked), leaked);
  assert.match(out, /authorization: \[secret\]/);
  assert.equal(redact("x".repeat(5000)).length, 1200, "bounded");
  assert.equal(logExcerpt("step 1\nstep 2\nall good"), "step 1\nstep 2\nall good", "no error lines: the last lines");
  assert.equal(logExcerpt("\u001b[31mError: boom\u001b[0m\nok"), "Error: boom");
});

test("two workflows' jobs of one name are two checks, and a re-run in the same suite replaces the earlier run", () => {
  const run = (id: number, suite: number, conclusion: string) => checkRunEntry({ id, name: "build", app: { slug: "github-actions" }, status: "completed", conclusion,
    check_suite: { id: suite }, completed_at: `2026-12-01T00:00:0${id % 10}Z` }, t => t)!;
  const record = (entries: any[]) => ({ checks: Object.fromEntries(entries.map(e => [e.key, e])), reviews: {} }) as any;
  // workflow "CI" fails its build job, workflow "Release" passes its own build job, on the same head
  const both = summarize(record([run(100, 7, "failure"), run(101, 8, "success")]));
  assert.deepEqual([both.state, both.total, both.failing], ["failing", 2, ["build"]]);
  // a re-run of CI's build job (a new check run in the same suite) replaces the failure
  const rerun = summarize(record([run(100, 7, "failure"), run(101, 8, "success"), run(102, 7, "success")]));
  assert.deepEqual([rerun.state, rerun.total, rerun.passed], ["passing", 2, 2]);
});
