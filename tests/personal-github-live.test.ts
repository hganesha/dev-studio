import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { DesktopGitHubPublisher } from "../packages/integration-engine/personal-github.ts";
import { run } from "../packages/common/fsutil.ts";

// Opt in with a disposable, initialized repository and the active gh login in the controller's OS.
const repository = process.env.DEVSTUDIO_TEST_GITHUB_REPO;
const account = process.env.DEVSTUDIO_TEST_GITHUB_ACCOUNT;
test("personal account publishes one draft at the independently verified SHA", { skip: !repository || !account, timeout: 180_000 }, async () => {
  assert.match(repository!, /^[\w.-]+\/[\w.-]+$/);
  const dir = join(DATA, "dummy-copy");
  const cloned = await run("gh", ["repo", "clone", repository!, dir]);
  assert.equal(cloned.code, 0, "Could not clone the disposable repository");
  const p = await createPlatform({ dataDir: DATA, desktopGitHub: true });
  try {
    await p.selectGitHub(account);
    const repo = await p.registerRepository(dir);
    const initiative = await p.createInitiative("Qualify desktop draft delivery", "Add the checked fixture file", [repo.id], "feature", { test: "test -f done.txt" });
    const plan = await p.planInitiative(initiative.id);
    plan.packages[0].spec.execution.fixture = { stepDelayMs: 5, edits: [{ path: "done.txt", content: "verified" }] };
    p.approvePlan(plan.id);
    const execution = await p.engine.dispatch(plan.id, "WP-01", { harness: "fixture" });
    await waitFor(() => ["Succeeded", "Failed"].includes(execution.state));
    assert.equal(execution.state, "Succeeded", execution.error);
    const batch = p.integration.enqueue(initiative.id, [execution.changeSetId!]);
    await p.integration.process(batch.id, "pull-request");
    const delivery = Object.values(p.store.state.deliveries).find(d => d.batchId === batch.id)!;
    const target = delivery.pullRequest!;
    const branch = "devstudio/delivery/" + initiative.id.toLowerCase();
    assert.equal(target.personalGitHub?.account, account!.toLowerCase());
    // Exercise the publisher a second time, bypassing the completed batch's local idempotency shortcut.
    const second = await new DesktopGitHubPublisher(() => account).publish({ checkout: batch.candidatePath!, target, branch, head: batch.validatedHead!, title: initiative.title });
    assert.equal(second.number, target.number);
    assert.equal(second.created, false);
    const remote = await run("gh", ["pr", "list", "--repo", repository!, "--head", branch, "--state", "all", "--json", "number,headRefOid,isDraft,author,url"]);
    assert.equal(remote.code, 0);
    const pulls = JSON.parse(remote.stdout);
    assert.equal(pulls.length, 1);
    assert.equal(pulls[0].headRefOid, batch.validatedHead);
    assert.equal(pulls[0].isDraft, true);
    assert.equal(pulls[0].author.login.toLowerCase(), account!.toLowerCase());
    console.log(pulls[0].url, batch.validatedHead);
  } finally { p.stopHeartbeat(); }
});
