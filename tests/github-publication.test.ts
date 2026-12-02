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
