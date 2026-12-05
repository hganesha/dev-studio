import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { checkedGit, type run } from "../packages/common/fsutil.ts";
import { IntegrationEngine } from "../packages/integration-engine/integration.ts";
import { GitHubPublisher } from "../packages/integration-engine/github.ts";
import { PersonalGitHub, DesktopGitHubPublisher } from "../packages/integration-engine/personal-github.ts";
import { createTreeVerifier } from "../packages/verification-engine/runtime.ts";

test("personal GitHub pins identity across failed writes, a lost PR response and retry", async () => {
  let selected: string | undefined = "dev";
  let active = "dev", tokenLogin = "dev", canPush = true, expired = false, repositoryId = 32;
  let switchDuringPush = false;
  let head = "", posts = 0, pushes = 0;
  const secret = "gho_sample_test_credential_only";
  const ok = (stdout: string, code = 0) => ({ code, stdout, stderr: "" });
  const cli: typeof run = async (command, args, opts) => {
    assert.equal(command, "gh");
    assert.equal(opts?.env?.GH_TOKEN, undefined);
    assert.equal(opts?.env?.GITHUB_TOKEN, undefined);
    if (args[0] === "api") return ok(active, expired ? 1 : 0);
    assert.deepEqual(args, ["auth", "token", "--hostname", "github.com"]);
    return ok(secret);
  };
  const api: typeof fetch = async (input, options) => {
    assert.equal(new Headers(options?.headers).get("authorization"), "Bearer " + secret);
    const path = new URL(String(input)).pathname;
    if (path === "/user") return Response.json({ id: 11, login: tokenLogin });
    if (path === "/repos/example/sample") return Response.json({ id: repositoryId, full_name: "example/sample", permissions: { push: canPush }, default_branch: "main" });
    assert.equal(path, "/repos/example/sample/pulls");
    if (options?.method === "POST") { posts++; throw new Error("connection timed out after GitHub created the draft"); }
    return Response.json(posts ? [{ number: 12 }] : []);
  };
  const transport: typeof run = async (_, args) => {
    if (args[0] === "ls-remote") return ok(head ? head + "\t" + args.at(-1) : "", head ? 0 : 2);
    assert.equal(args[0], "push");
    if (++pushes === 1) return ok("", 1);
    head = args.at(-1)!.split(":")[0];
    if (switchDuringPush) active = "another";
    return ok("");
  };
  const publisher = new DesktopGitHubPublisher(() => selected, new PersonalGitHub(cli, api), undefined, (token, guard) => new GitHubPublisher(token, api, transport, guard));
  const dir = join(DATA, "source");
  mkdirSync(dir); writeFileSync(join(dir, "seed"), "seed");
  await checkedGit(dir, "init", "-q", "-b", "main");
  await checkedGit(dir, "add", "seed");
  await checkedGit(dir, "-c", "user.name=fixture", "-c", "user.email=fixture@devstudio.local", "commit", "-qm", "seed");
  await checkedGit(dir, "remote", "add", "origin", "https://github.com/example/sample.git");
  const p = await createPlatform({ dataDir: DATA });
  try {
    const repo = await p.registerRepository(dir);
    const integration = new IntegrationEngine(p.store, p.ledger, p.artifacts, createTreeVerifier(p.runtimes), publisher);
    async function verifiedBatch() {
      const initiative = await p.createInitiative("Write a fixture", "Add checked file", [repo.id], "feature", { test: "test -f done.txt" });
      const plan = await p.planInitiative(initiative.id);
      plan.packages[0].spec.execution.fixture = { stepDelayMs: 5, edits: [{ path: "done.txt", content: "verified" }] };
      p.approvePlan(plan.id);
      const ex = await p.engine.dispatch(plan.id, "WP-01", { harness: "fixture" });
      await waitFor(() => ["Succeeded","Failed"].includes(ex.state));
      assert.equal(ex.state, "Succeeded", ex.error);
      return integration.enqueue(initiative.id, [ex.changeSetId!]);
    }
    const batch = await verifiedBatch();
    await assert.rejects(integration.process(batch.id, "pull-request"), /publication failed/);
    const pinned = batch.pendingDelivery!.pullRequest!;
    assert.deepEqual(pinned.personalGitHub, { host: "github.com", account: "dev", accountId: 11, repositoryId });
    active = "another";
    await assert.rejects(integration.process(batch.id), /active GitHub CLI account differs/);
    active = "dev"; tokenLogin = "another";
    await assert.rejects(integration.process(batch.id), /confirm the selected account/);
    tokenLogin = "dev"; selected = undefined;
    await assert.rejects(integration.process(batch.id), /credential selection changed/);
    selected = "dev"; expired = true;
    await assert.rejects(integration.process(batch.id), /sign-in is unavailable/);
    expired = false; canPush = false;
    await assert.rejects(integration.process(batch.id), /write access/);
    canPush = true; repositoryId++;
    await assert.rejects(integration.process(batch.id), /repository changed/);
    assert.equal(pushes, 1);
    repositoryId--;
    switchDuringPush = true;
    await assert.rejects(integration.process(batch.id), /active GitHub CLI account differs/);
    assert.equal(posts, 0);
    active = "dev"; switchDuringPush = false;
    await assert.rejects(integration.process(batch.id), /timed out/);
    await integration.process(batch.id);
    assert.equal(batch.state, "published");
    assert.equal(batch.validatedHead, head);
    assert.equal(posts, 1);
    assert.equal(pushes, 2);
    assert.ok(!JSON.stringify(p.store.state).includes(secret));
    expired = true;
    const patch = await verifiedBatch();
    await integration.process(patch.id, "patch-bundle");
    assert.equal(patch.state, "published");
    assert.ok(Object.values(p.store.state.deliveries).find(d => d.batchId === patch.id)?.artifact);
  } finally { p.stopHeartbeat(); }
});
