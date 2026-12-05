import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { checkedGit, git } from "../packages/common/fsutil.ts";
import { IntegrationEngine } from "../packages/integration-engine/integration.ts";
import { GitHubPublisher } from "../packages/integration-engine/github.ts";
import { createTreeVerifier } from "../packages/verification-engine/runtime.ts";
import { ALICE, connectedStudio, filesContaining, runFixtureTask } from "./github-fixture.ts";

test("GitHub publication retries a validated head without pushing twice or creating a duplicate draft", async () => {
  const p = await createPlatform({ dataDir: DATA });
  const dir = join(DATA, "source");
  mkdirSync(dir);
  writeFileSync(join(dir, "readme.txt"), "baseline");
  await checkedGit(dir, "init", "-q", "-b", "main");
  await checkedGit(dir, "add", "-A");
  await checkedGit(dir, "-c", "user.name=fixture", "-c", "user.email=fixture@devstudio.local", "commit", "-qm", "baseline");
  await checkedGit(dir, "remote", "add", "origin", "git@github.com:example/sample.git");
  const repo = await p.registerRepository(dir);
  const initiative = await p.createInitiative("Publish approved fixture", "Add one file", [repo.id], "feature", { test: "test -f done.txt" });
  const plan = await p.planInitiative(initiative.id);
  plan.packages[0].spec.execution.fixture = { stepDelayMs: 5, edits: [{ path: "done.txt", content: "verified" }] };
  p.approvePlan(plan.id);
  const execution = await p.engine.dispatch(plan.id, "WP-01", { harness: "fixture" });
  await waitFor(() => execution.state === "Succeeded" || execution.state === "Failed", 15_000, 20);
  assert.equal(execution.state, "Succeeded", execution.error);

  const token = "fixture_credential_not_for_a_live_forge";
  let publishedSha: string | undefined, pushes = 0, apiPosts = 0, success = false;
  const mockApi: typeof fetch = async (input, options) => {
    const address = new URL(String(input));
    assert.equal(address.origin, "https://api.github.com");
    assert.equal(new Headers(options?.headers).get("authorization"), `Bearer ${token}`);
    if (options?.method === "POST") {
      apiPosts++;
      assert.equal(JSON.parse(String(options.body)).draft, true);
      assert.equal(JSON.parse(String(options.body)).base, "main");
      return apiPosts === 1 ? Response.json({}, { status: 503 }) : Response.json({ number: 12 }, { status: 201 });
    }
    if (address.pathname.endsWith("/pulls")) return Response.json(success ? [{ number: 12 }] : []);
    return Response.json({ default_branch: "main" });
  };
  const mockGit: typeof import("../packages/common/fsutil.ts").run = async (_, args, options) => {
    assert.equal(args.includes(token), false);
    assert.equal(options?.env?.GIT_ALLOW_PROTOCOL, "https");
    if (args[0] === "push") {
      pushes++;
      assert.match(args.find(arg => arg.startsWith("--force-with-lease="))!, /refs\/heads\/devstudio\/delivery\/init-[a-z0-9]+:$/);
      publishedSha = args.at(-1)!.split(":")[0];
      return { code: 0, stdout: "", stderr: "" };
    }
    assert.equal(args[0], "ls-remote");
    return publishedSha ? { code: 0, stdout: `${publishedSha}\t${args.at(-1)}\n`, stderr: "" } :
      { code: 2, stdout: "", stderr: "" };
  };
  const integration = new IntegrationEngine(p.store, p.ledger, p.artifacts, createTreeVerifier(p.runtimes),
    new GitHubPublisher(() => token, mockApi, mockGit));
  const batch = integration.enqueue(initiative.id, [execution.changeSetId!]);
  await assert.rejects(integration.process(batch.id, "pull-request"), /HTTP 503/);
  assert.equal(batch.state, "validated");
  assert.equal(batch.validatedHead, publishedSha);
  assert.equal(batch.acceptedHead, undefined);
  await integration.process(batch.id);
  success = true;
  assert.equal(batch.state, "published");
  await integration.process(batch.id);
  assert.equal(pushes, 1);
  assert.equal(apiPosts, 2);
  const delivery = Object.values(p.store.state.deliveries).find(record => record.batchId === batch.id);
  assert.equal(delivery?.pullRequest?.url, "https://github.com/example/sample/pull/12");
  assert.notEqual((await git(dir, "rev-parse", "--verify", `devstudio/delivery/${initiative.id.toLowerCase()}`)).code, 0);
});

// ───────── wave1-B5: App-backed draft delivery for a bound repository (fixture HTTP and Git transports; no live GitHub) ─────────

test("App delivery: a crash after the push and a crash after the draft is opened both recover the same outcome, and nothing leaks", { timeout: 180_000 }, async () => {
  const { fx, p, connection, open } = await connectedStudio(join(DATA, "app-crash"));
  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  const { initiative, execution } = await runFixtureTask(p, binding.repositoryId, "Deliver through the App");
  const batch = p.integration.enqueue(initiative.id, [execution.changeSetId!]);
  const branch = `devstudio/delivery/${initiative.id.toLowerCase()}`;

  // 1. the push lands on GitHub, then the connection drops before Studio hears back
  fx.faults.afterPush = true;
  await assert.rejects(p.integration.process(batch.id, "pull-request"), /stopped after the push/);
  assert.equal(batch.state, "validated");
  assert.equal(fx.pushes.length, 1);
  assert.equal(await fx.refOf(101, branch), batch.validatedHead, "the branch is on GitHub");
  const pushKey = `push:${binding.id}:${branch}:${batch.validatedHead}`;
  assert.equal(p.store.state.githubOperations[pushKey].state, "intended", "the journal says the push may or may not have happened");
  assert.equal(p.store.state.batches[batch.id].pendingDelivery?.pullRequest?.via, "app");

  // 2. the controller restarts; the retry finds the head already there (no second push), then GitHub opens the draft and the reply is lost
  const restarted = await open();
  fx.faults.afterCreatePull = true;
  await assert.rejects(restarted.integration.process(batch.id), /stopped after the draft was opened/);
  assert.equal(fx.pushes.length, 1, "no second push");
  assert.equal(restarted.store.state.githubOperations[pushKey].state, "succeeded");
  assert.equal(fx.pulls.length, 1, "GitHub has the draft");
  const pullKey = `pull-request:${binding.id}:${branch}:${batch.validatedHead}`;
  assert.equal(restarted.store.state.githubOperations[pullKey].state, "intended");

  // 3. another restart: the retry recognises the draft it opened (it names the validated commit) instead of opening another
  const again = await open();
  const done = await again.integration.process(batch.id);
  assert.equal(done.state, "published");
  assert.equal(fx.pulls.length, 1, "no duplicate draft");
  assert.equal(fx.pushes.length, 1);
  assert.equal(fx.pulls[0].draft, true);
  assert.equal(fx.pulls[0].base, "main");
  const delivery = Object.values(again.store.state.deliveries).find(record => record.batchId === batch.id)!;
  assert.equal(delivery.pullRequest?.url, "https://github.com/acme/widgets/pull/1");
  assert.deepEqual([delivery.pullRequest?.via, delivery.pullRequest?.bindingId, delivery.pullRequest?.githubRepositoryId, delivery.pullRequest?.nodeId],
    ["app", binding.id, 101, fx.pulls[0].node_id]);
  assert.equal(delivery.undo?.createdPullRequest, true, "Studio knows it opened the draft, so an undo may close it");
  assert.deepEqual(again.store.state.githubOperations[pullKey].outcome, { number: 1, url: delivery.pullRequest?.url, created: true, nodeId: fx.pulls[0].node_id });
  // every credential was scoped to one repository and the operation's permissions
  for (const request of fx.mintRequests.filter(r => r.repository_ids)) assert.deepEqual(request.repository_ids, [101]);
  assert.ok(fx.mintRequests.some(r => r.permissions.contents === "write" && !("pull_requests" in r.permissions)), "the push token cannot touch pull requests");
  assert.ok(fx.mintRequests.some(r => r.permissions.pull_requests === "write" && !("contents" in r.permissions)), "the pull-request token cannot push");

  // redaction: no token or key is in the state, the ledger, artifacts (briefs, patches, evidence) or anywhere else in the data directory
  const pemLines = fx.key.pem.split("\n").filter(line => line.length >= 32 && !line.startsWith("-----"));
  assert.ok(fx.issued.length >= 4);
  for (const value of [...fx.issued, ...pemLines]) {
    // the data directory holds the state, the ledger, artifacts (briefs, patches, evidence), the harness checkouts and the managed clone
    assert.deepEqual(filesContaining(again.dataDir, value), [], "no file in the data directory holds a credential");
    assert.ok(!again.ledger.query({}).some(e => JSON.stringify(e).includes(value)), "no event carries it");
  }
});

test("App delivery: a delivery branch that someone else moved blocks the retry, with the reason recorded", { timeout: 180_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "app-moved"));
  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  const { initiative, execution } = await runFixtureTask(p, binding.repositoryId, "Moved branch");
  const batch = p.integration.enqueue(initiative.id, [execution.changeSetId!]);
  const branch = `devstudio/delivery/${initiative.id.toLowerCase()}`;
  fx.faults.failPush = true;
  await assert.rejects(p.integration.process(batch.id, "pull-request"), /publication failed; try again/);
  assert.equal(await fx.refOf(101, branch), undefined);
  const outsider = await fx.commitOnGitHub(101, branch, "theirs.txt", "someone else");
  await assert.rejects(p.integration.process(batch.id), /moved to [0-9a-f]{12}, which Studio did not publish/);
  assert.equal(await fx.refOf(101, branch), outsider, "Studio did not overwrite it");
  assert.equal(fx.pulls.length, 0);
  assert.equal(batch.state, "validated");
  const op = p.store.state.githubOperations[`push:${binding.id}:${branch}:${batch.validatedHead}`];
  assert.equal(op.state, "blocked");
  assert.match(op.detail!, /moved to/);
  assert.ok(p.ledger.query({}).some(e => e.eventType === "github.operation.blocked"));
  // still blocked on the next try: nothing is overwritten by retrying
  await assert.rejects(p.integration.process(batch.id), /which Studio did not publish/);
  assert.equal(fx.pushes.length, 0);
});

test("App delivery: a push whose reply is lost is settled by reading the branch, not by pushing again", { timeout: 180_000 }, async () => {
  const { fx, p, connection } = await connectedStudio(join(DATA, "app-lost-reply"));
  const [binding] = await p.github.importRepositories({ connectionId: connection.id, installationId: 77, githubRepositoryIds: [101] }, ALICE);
  const { initiative, execution } = await runFixtureTask(p, binding.repositoryId, "Lost reply");
  const batch = p.integration.enqueue(initiative.id, [execution.changeSetId!]);
  fx.faults.lostPushReply = true;
  assert.equal((await p.integration.process(batch.id, "pull-request")).state, "published");
  assert.equal(fx.pushes.length, 1);
  assert.equal(fx.pulls.length, 1);
  assert.equal(p.store.state.githubOperations[`push:${binding.id}:devstudio/delivery/${initiative.id.toLowerCase()}:${batch.validatedHead}`].state, "succeeded");
});
