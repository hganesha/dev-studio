import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import Fastify from "fastify";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { webhookIngress, WEBHOOK_PATH } from "../apps/control-plane/src/github-webhook-ingress.ts";
import { verifySignature } from "../packages/github-app/ci.ts";
import { WEBHOOK_VALUE, connectedStudio, deliveredDraft, filesContaining } from "./github-fixture.ts";

// wave2-B1 (docs/github-integration-plan.md §4 "Observe CI", Phase 3): the signed webhook inbox. Deliveries are built and
// signed by the fixture exactly as GitHub sends them; nothing here reaches GitHub.

const ADMIN = "synthetic_admin_token_for_webhook_tests_only_0001";
const OUTSIDER = "synthetic_outsider_token_for_webhook_tests_0002";

/** A server composed as the controller composes it: the webhook ingress in front of the Studio API with sign-in on. */
async function studioServer(p: Awaited<ReturnType<typeof connectedStudio>>["p"]) {
  const ingress = webhookIngress(() => p.githubCi);
  const app = Fastify({ serverFactory: handler => createServer((req, res) => { if (!ingress(req, res)) handler(req, res); }) });
  installAccess(app, parseCredentials([{ id: "alice", role: "admin", token: ADMIN }, { id: "outsider", role: "approver", workspaces: ["other"], token: OUTSIDER }]));
  await registerRoutes(app, p);
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  return { app, base };
}

test("a bad signature, a missing one, a tampered body and another App's delivery are refused before anything is stored", { timeout: 120_000 }, async () => {
  const { fx, p } = await connectedStudio(join(DATA, "webhook-signature"));
  const { app, base } = await studioServer(p);
  try {
    const payload = fx.checkRun(101, { head_sha: "a".repeat(40), name: "test", conclusion: "failure", branch: "devstudio/delivery/x" });
    const post = (headers: Record<string, string>, body: Buffer | string) => fetch(base + WEBHOOK_PATH, { method: "POST", headers, body: body as BodyInit });

    const wrong = fx.webhook("check_run", payload, { secret: "not-the-secret" });
    assert.equal((await post(wrong.headers, wrong.body)).status, 401);
    const unsigned = fx.webhook("check_run", payload);
    delete unsigned.headers["x-hub-signature-256"];
    assert.equal((await post(unsigned.headers, unsigned.body)).status, 401);
    const signed = fx.webhook("check_run", payload);
    const tampered = Buffer.from(signed.body.toString().replace('"failure"', '"success"'));
    assert.equal((await post(signed.headers, tampered)).status, 401, "the signature covers the raw body");
    const otherApp = fx.webhook("check_run", payload);
    otherApp.headers["x-github-hook-installation-target-id"] = "999";
    assert.equal((await post(otherApp.headers, otherApp.body)).status, 401, "a delivery for another App is checked against no secret");
    assert.deepEqual(p.store.state.githubWebhookInbox, {}, "nothing about a refused delivery is stored");
    assert.equal(p.ledger.query({}).filter(e => e.eventType === "github.webhook.rejected").length, 1, "refusals are recorded at most once a minute");
    const health = (await (await fetch(`${base}/api/github/connections`, { headers: { authorization: `Bearer ${ADMIN}` } })).json()).webhooks;
    assert.equal((Object.values(health)[0] as any).rejected, 4);

    // the ingress is narrow: POST, JSON and a bounded body only; it serves nothing else
    assert.equal((await fetch(base + WEBHOOK_PATH)).status, 405);
    assert.equal((await post({ ...signed.headers, "content-type": "application/x-www-form-urlencoded" }, signed.body)).status, 415);
    assert.equal((await post(signed.headers, Buffer.alloc(6 * 1024 * 1024, 32))).status, 413);
    assert.equal(verifySignature(signed.body, signed.headers["x-hub-signature-256"], WEBHOOK_VALUE), true);
    assert.equal(verifySignature(signed.body, "sha256=00", WEBHOOK_VALUE), false);

    // it works outside the role gate (no Studio credential), and the Studio API behind it still demands one
    const ping = fx.webhook("ping", { zen: "Keep it logically awesome.", hook_id: 1 });
    assert.equal((await post(ping.headers, ping.body)).status, 200);
    assert.equal((await fetch(`${base}/api/github/connections`)).status, 401, "the Studio API still needs sign-in");
    assert.equal((await fetch(`${base}/api/github/connections`, { method: "POST", headers: signed.headers, body: signed.body as BodyInit })).status, 401,
      "a signed body opens nothing but the ingress");
    const accepted = await post(signed.headers, signed.body);
    assert.equal(accepted.status, 202);
    assert.equal(Object.keys(p.store.state.githubWebhookInbox).length, 1);
    const push = fx.webhook("push", { ref: "refs/heads/main", repository: { id: 101 }, installation: { id: 77 } });
    const ignored = await post(push.headers, push.body);
    assert.equal(ignored.status, 202);
    assert.match((await ignored.json()).ignored, /does not use/);
    assert.equal(Object.keys(p.store.state.githubWebhookInbox).length, 1, "an event Studio does not use is not stored");
  } finally { await app.close(); }
});

test("a replayed delivery is a no-op, a replay with a different body is noted and not applied, and a stored delivery survives a restart", { timeout: 120_000 }, async () => {
  const { fx, p, connection, open } = await connectedStudio(join(DATA, "webhook-replay"));
  const { head, branch } = await deliveredDraft(p, connection.id);
  const first = fx.webhook("check_run", fx.checkRun(101, { head_sha: head, name: "test", conclusion: "failure", branch }), { deliveryId: "11111111-aaaa-bbbb-cccc-000000000001" });
  assert.equal(p.githubCi.receive(first).status, 202);
  await p.githubCi.drain();
  const ci = () => Object.values(p.store.state.githubCi).find(r => r.headSha === head)!;
  assert.equal(Object.values(ci().checks)[0].state, "failed");
  const before = JSON.stringify(ci());

  const again = p.githubCi.receive(first);
  assert.deepEqual([again.status, again.body], [200, { duplicate: true }]);
  // GitHub would never do this, but a forged or confused replay of the same ID with another body changes nothing
  const forged = fx.webhook("check_run", fx.checkRun(101, { head_sha: head, name: "test", conclusion: "success", branch }), { deliveryId: "11111111-aaaa-bbbb-cccc-000000000001" });
  assert.equal(p.githubCi.receive(forged).status, 200);
  await p.githubCi.drain();
  assert.equal(JSON.stringify(ci()), before, "the replays changed nothing");
  const entry = p.store.state.githubWebhookInbox["11111111-aaaa-bbbb-cccc-000000000001"];
  assert.equal(entry.replays, 2);
  assert.match(entry.detail!, /different body/);
  assert.equal(Object.keys(p.store.state.githubWebhookInbox).length, 1);

  // stored before processing: a delivery received just before the controller stopped is processed when it starts again
  const late = fx.webhook("check_run", fx.checkRun(101, { head_sha: head, name: "lint", conclusion: "success", branch }), { deliveryId: "11111111-aaaa-bbbb-cccc-000000000002" });
  assert.equal(p.githubCi.receive(late, { process: false }).status, 202);
  assert.equal(p.store.state.githubWebhookInbox["11111111-aaaa-bbbb-cccc-000000000002"].state, "received");
  const restarted = await open();
  await waitFor(() => restarted.store.state.githubWebhookInbox["11111111-aaaa-bbbb-cccc-000000000002"]?.state === "processed", 10_000, 20);
  assert.ok(Object.values(Object.values(restarted.store.state.githubCi).find(r => r.headSha === head)!.checks).some(c => c.name === "lint"));
  assert.equal(restarted.githubCi.receive(late).status, 200, "and after the restart it is still a replay");

  // one that failed while processing (a transient error) is tried again when GitHub redelivers it, as the failure asked
  restarted.store.mutate(st => { Object.assign(st.githubWebhookInbox["11111111-aaaa-bbbb-cccc-000000000002"], { state: "failed", detail: "transient" }); });
  const retried = restarted.githubCi.receive(late);
  assert.deepEqual([retried.status, retried.body], [202, { retried: true }]);
  await restarted.githubCi.drain();
  assert.equal(restarted.store.state.githubWebhookInbox["11111111-aaaa-bbbb-cccc-000000000002"].state, "processed");
});

test("events applied out of order reach the state they describe, not the order they arrived in", { timeout: 120_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "webhook-order"));
  const { head, branch, number, initiative } = await deliveredDraft(p, connection.id);
  // a check run: queued, then running, then failed — delivered newest first
  const queued = fx.checkRun(101, { head_sha: head, name: "test", status: "queued", branch });
  const id = queued.check_run.id;
  fx.clock.now += 1000;
  const running = fx.checkRun(101, { id, head_sha: head, name: "test", status: "in_progress", branch });
  fx.clock.now += 1000;
  const failed = fx.checkRun(101, { id, head_sha: head, name: "test", conclusion: "failure", branch });
  // a workflow run's second attempt passes; its first attempt's failure arrives last
  const attempt1 = fx.workflowRun(101, { head_sha: head, name: "CI", conclusion: "failure", branch });
  fx.clock.now += 1000;
  const attempt2 = fx.workflowRun(101, { id: attempt1.workflow_run.id, head_sha: head, name: "CI", attempt: 2, conclusion: "success", branch });
  for (const [event, payload] of [["check_run", failed], ["workflow_run", attempt2], ["check_run", running], ["workflow_run", attempt1], ["check_run", queued]] as const) {
    assert.equal(p.githubCi.receive(fx.webhook(event, payload), { process: false }).status, 202);
  }
  await p.githubCi.drain();
  const record = Object.values(p.store.state.githubCi).find(r => r.headSha === head)!;
  assert.equal(record.checks[`check:${id}`].state, "failed", "an older 'running' never overwrites the result");
  assert.deepEqual([record.checks[`run:${attempt1.workflow_run.id}`].attempt, record.checks[`run:${attempt1.workflow_run.id}`].state], [2, "passed"],
    "the first attempt's failure arriving last does not undo the second attempt");
  // the worker applied them in the order of what they describe
  const order = Object.values(p.store.state.githubWebhookInbox).sort((a, b) => a.processedAt!.localeCompare(b.processedAt!) || 0);
  assert.ok(order.every(e => e.state === "processed"));

  // pull request descriptions: the newer head arrives first, the older one later; the newer one stays current
  const older = await fx.pullPayload(number, "opened");
  await fx.commitOnGitHub(101, branch, "later.txt", "a push on GitHub");
  fx.touchPull(number);
  const newer = await fx.pullPayload(number, "synchronize");
  p.githubCi.receive(fx.webhook("pull_request", newer));
  await p.githubCi.drain();
  p.githubCi.receive(fx.webhook("pull_request", older));
  await p.githubCi.drain();
  const pull = Object.values(p.store.state.githubPullRequests)[0];
  assert.equal(pull.headSha, newer.pull_request.head.sha);
  assert.deepEqual(pull.heads.map(h => h.sha), [head, newer.pull_request.head.sha], "both heads are history, oldest first");
  assert.equal(p.githubCi.timeline(initiative.id)[0].head, newer.pull_request.head.sha);
});

test("an uninstalled App: the installation event marks it removed, its bindings unavailable, and CI says why it is not visible", { timeout: 120_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "webhook-uninstall"));
  const { initiative, binding, head, branch } = await deliveredDraft(p, connection.id);
  p.githubCi.receive(fx.webhook("check_run", fx.checkRun(101, { head_sha: head, name: "test", conclusion: "success", branch })));
  await p.githubCi.drain();
  assert.equal(p.githubCi.timeline(initiative.id)[0].summary.state, "passing");

  fx.uninstall(77);
  p.githubCi.receive(fx.webhook("installation", { action: "deleted", installation: { id: 77, account: { login: "acme" } }, repositories: [{ id: 101 }, { id: 102 }] }));
  await p.githubCi.drain();
  assert.equal(p.store.state.githubInstallations[`${connection.id}:77`].state, "removed");
  assert.equal(p.store.state.repositoryBindings[binding.id].state, "unavailable");
  const [entry] = p.githubCi.timeline(initiative.id);
  assert.equal(entry.note, "Not visible: the GitHub App was uninstalled.");
  assert.equal(p.githubCi.attention(initiative.id).length, 0);
  assert.equal((await p.githubCi.pollInitiative(initiative.id))[0].polled, false, "nothing is read through an installation that is gone");

  // an installation Studio never connected is not acted on
  p.githubCi.receive(fx.webhook("installation", { action: "created", installation: { id: 4040, account: { login: "acme" } } }));
  await p.githubCi.drain();
  assert.match(Object.values(p.store.state.githubWebhookInbox).find(e => e.installationId === 4040)!.detail!, /not connected/);
});

test("the inbox keeps normalized, redacted facts only: no payload, token, secret or log line in clear", { timeout: 120_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "webhook-redaction"));
  const { head, branch, number } = await deliveredDraft(p, connection.id);
  const token = fx.issued.at(-1)!;
  const marker = "private-sender-detail-not-for-studio";
  const payload = { ...fx.checkRun(101, { head_sha: head, name: "test", conclusion: "failure", branch, output: { title: "Tests failed",
    summary: `Using ${token} and ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 with password=hunter2-secret and ${WEBHOOK_VALUE}` } }), sender: { login: marker } };
  p.githubCi.receive(fx.webhook("check_run", payload));
  p.githubCi.receive(fx.webhook("pull_request_review", await fx.pullPayload(number, "submitted", fx.review(101, number, { user: "rev", state: "CHANGES_REQUESTED", commit_id: head }))));
  await p.githubCi.drain();
  const check = Object.values(Object.values(p.store.state.githubCi).find(r => r.headSha === head)!.checks)[0];
  assert.match(check.excerpt!, /^Tests failed: Using \[secret\] and \[secret\] with password=\[secret\] and \[secret\]$/);
  for (const value of [token, "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", "hunter2-secret", WEBHOOK_VALUE, marker]) {
    assert.deepEqual(filesContaining(p.dataDir, value), [], `${value.slice(0, 12)}… is not in the data directory`);
  }
  const stored = JSON.stringify(p.store.state.githubWebhookInbox);
  assert.ok(!stored.includes("pull_request\":{") && !stored.includes("\"sender\""), "the raw payload is not kept");
});

test("someone limited to another workspace sees no CI, binding detail or webhook delivery of this one", { timeout: 120_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "webhook-scope"));
  p.scope.createWorkspace({ id: "other", name: "Other" }, "alice");
  const { initiative, binding, head, branch } = await deliveredDraft(p, connection.id);
  p.githubCi.receive(fx.webhook("check_run", fx.checkRun(101, { head_sha: head, name: "test", conclusion: "failure", branch })));
  await p.githubCi.drain();
  const { app, base } = await studioServer(p);
  try {
    const get = async (url: string, token: string) => fetch(base + url, { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await get(`/api/initiatives/${initiative.id}/github-ci`, ADMIN)).status, 200);
    assert.equal((await (await get(`/api/initiatives/${initiative.id}/github-ci`, ADMIN)).json())[0].summary.failing[0], "test");
    assert.equal((await get(`/api/initiatives/${initiative.id}/github-ci`, OUTSIDER)).status, 404);
    assert.equal((await get(`/api/github/bindings/${binding.id}/detail`, OUTSIDER)).status, 404);
    assert.equal((await get(`/api/github/bindings/${binding.id}/detail`, ADMIN)).status, 200);
    assert.equal((await (await get("/api/github/webhook-deliveries", ADMIN)).json()).length, 1);
    assert.deepEqual(await (await get("/api/github/webhook-deliveries", OUTSIDER)).json(), []);
    assert.ok(!(await (await get("/api/attention", OUTSIDER)).json()).some((a: any) => a.kind === "ci-failed"));
    assert.ok((await (await get("/api/attention", ADMIN)).json()).some((a: any) => a.kind === "ci-failed"));
    // refreshing CI reads GitHub: an operator action, refused to a viewer of another workspace before it reaches the handler
    assert.equal((await fetch(`${base}/api/initiatives/${initiative.id}/github-ci/refresh`, { method: "POST", headers: { authorization: `Bearer ${OUTSIDER}`, "content-type": "application/json" }, body: "{}" })).status, 404);
  } finally { await app.close(); }
});
