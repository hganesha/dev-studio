import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Fastify from "fastify";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { packageKey } from "../packages/persistence/store.ts";
import { IntegrationEngine } from "../packages/integration-engine/integration.ts";
import type { PullRequestPublisher, PullRequestRollback } from "../packages/integration-engine/github.ts";
import { createTreeVerifier } from "../packages/verification-engine/runtime.ts";
import { summarizeInitiative } from "../packages/workflow-runtime/summary.ts";

const pkgJson = (name: string) => JSON.stringify({ name, type: "module", scripts: { test: "node --test" } });
const noopTest = "import { test } from 'node:test'; test('placeholder', () => {});\n";
let counter = 0;
function makeRepo(name: string, files: Record<string, string>) {
  const dir = join(DATA, `src-${++counter}`, name);
  for (const [file, content] of Object.entries({ "package.json": pkgJson(name), ...files })) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), content); }
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]);
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "init");
  return dir;
}
const gitOut = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const refOf = (dir: string, branch: string) => { try { return gitOut(dir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`); } catch { return undefined; } };

/** Two repositories, one step each, both run to "ready to deliver". */
async function twoRepositoryTask() {
  const dataDir = join(DATA, `platform-${++counter}`);
  const studio = await createPlatform({ dataDir, reconcile: false });
  const api = await studio.registerRepository(makeRepo("api", { "src/version.js": "export const v = 1;\n", "test/version.test.js": noopTest }), "api", {});
  const web = await studio.registerRepository(makeRepo("web", { "src/app.js": "export const app = 1;\n", "test/app.test.js": noopTest }), "web", {});
  await studio.inspectRepository(api.id); await studio.inspectRepository(web.id);
  const ini = await studio.createInitiative("Add status", "Add health to api and status to web", [api.id, web.id], "feature");
  const plan = await studio.planInitiative(ini.id);
  const edit = (w: typeof plan.packages[number], path: string, content: string) => {
    w.spec.execution.preferredHarness = "fixture"; w.spec.execution.fallbackHarnesses = ["fixture"];
    w.spec.execution.fixture = { edits: [{ path, content }] }; w.spec.scope = { writable: [path], protected: [] };
  };
  const forRepo = (id: string) => plan.packages.find(w => w.spec.repositories[0].id === id)!;
  edit(forRepo(api.id), "src/health.js", "export const health = () => 'ok';\n");
  edit(forRepo(web.id), "src/status.js", "export const status = () => 'up';\n");
  studio.approvePlan(plan.id);
  for (const r of studio.engine.readiness(plan.id).filter(x => x.ready)) await studio.engine.dispatch(plan.id, r.packageId, { network: "approved-registry" });
  const state = (id: string) => studio.store.state.packageStates[packageKey(plan.id, id)]?.state;
  await waitFor(() => plan.packages.every(w => state(w.metadata.id) === "IntegrationQueued"), 120_000);
  const changeOf = (repositoryId: string) => Object.values(studio.store.state.executions)
    .find(e => e.planId === plan.id && e.workPackageId === forRepo(repositoryId).metadata.id && e.state === "Succeeded")!.changeSetId!;
  const apiBatch = studio.integration.enqueue(ini.id, [changeOf(api.id)]);
  const webBatch = studio.integration.enqueue(ini.id, [changeOf(web.id)]);
  const branch = `devstudio/delivery/${ini.id.toLowerCase()}`;
  const packageStates = () => plan.packages.map(w => state(w.metadata.id));
  return { studio, api, web, ini, plan, apiBatch, webBatch, branch, packageStates, dataDir,
    apiPath: studio.store.state.repositories[api.id].path, webPath: studio.store.state.repositories[web.id].path,
    initiative: () => studio.store.state.initiatives[ini.id] };
}
type Task = Awaited<ReturnType<typeof twoRepositoryTask>>;

/** An engine whose final check can be made to fail for the web change (it adds src/status.js), and whose pull-request publisher is fake. */
function engineFor(t: Task, extra: { failWebCheck?: () => boolean; publisher?: PullRequestPublisher } = {}) {
  const real = createTreeVerifier(t.studio.runtimes, () => true, t.studio.registry);
  const verify: typeof real = (source, commit, environment, command, overlay) =>
    extra.failWebCheck?.() && existsSync(join(source, "src/status.js")) ? Promise.resolve({ code: 1, stdout: "", stderr: "status page check failed" }) : real(source, commit, environment, command, overlay);
  return new IntegrationEngine(t.studio.store, t.studio.ledger, t.studio.artifacts, verify, extra.publisher);
}

/** A pretend GitHub: remembers which branches and draft pull requests exist, and can be told to fail. */
class FakeGitHub implements PullRequestPublisher {
  branches = new Map<string, string>(); pulls = new Map<number, "open" | "closed">(); log: string[] = [];
  rollbacks: PullRequestRollback[] = [];
  failPublishAt?: number; failRollback = false; publishCount = 0; beforePublish?: (n: number) => void;
  async target(path: string) { return { owner: "example", repository: path.split("/").at(-1)!, base: "main" }; }
  async publish(r: Parameters<PullRequestPublisher["publish"]>[0]) {
    const n = ++this.publishCount;
    this.log.push(`publish ${r.target.repository}`);
    this.beforePublish?.(n);
    if (n === this.failPublishAt) throw new Error("could not create draft pull request (HTTP 503)");
    this.branches.set(`${r.target.repository}:${r.branch}`, r.head); this.pulls.set(10 + n, "open");
    return { number: 10 + n, url: `https://github.com/${r.target.owner}/${r.target.repository}/pull/${10 + n}`, created: true };
  }
  async rollback(r: PullRequestRollback) {
    this.rollbacks.push(r);
    this.log.push(`rollback ${r.target.repository}`);
    if (this.failRollback) throw new Error("GitHub is unreachable");
    if (r.number) this.pulls.set(r.number, "closed");
    this.branches.delete(`${r.target.repository}:${r.branch}`);
  }
  openPulls() { return [...this.pulls].filter(([, s]) => s === "open").map(([n]) => n); }
}

/** The same, with the branch push separate from opening the pull request, as the real publisher does. */
class StagedGitHub extends FakeGitHub {
  pushCount = 0; failPushAt?: number;
  async push(r: { target: { repository: string }; branch: string; head: string }) {
    const n = ++this.pushCount;
    this.log.push(`push ${r.target.repository}`);
    if (n === this.failPushAt) throw new Error("GitHub branch publication failed or delivery head changed");
    this.branches.set(`${r.target.repository}:${r.branch}`, r.head);
  }
}

const groupOf = (t: Task) => Object.values(t.studio.store.state.deliveryGroups).find(g => g.initiativeId === t.ini.id)!;
const deliveredCount = (t: Task) => Object.values(t.studio.store.state.deliveries).filter(d => d.outcome === "created").length;

test("two repositories are delivered together: checked first, published together, one group", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const group = await t.studio.integration.processGroup(t.ini.id, [t.apiBatch.id, t.webBatch.id]);
  assert.equal(group.state, "published", group.detail);
  assert.match(group.detail, /Delivered to 2 repositories together/);
  assert.deepEqual(group.published, [t.apiBatch.id, t.webBatch.id]);
  for (const batch of [t.apiBatch, t.webBatch]) { assert.equal(batch.state, "published"); assert.equal(batch.groupId, group.id); }
  assert.match(gitOut(t.apiPath, "ls-tree", "-r", "--name-only", t.branch), /src\/health\.js/);
  assert.match(gitOut(t.webPath, "ls-tree", "-r", "--name-only", t.branch), /src\/status\.js/);
  assert.deepEqual(t.packageStates(), ["Delivered", "Delivered"]);
  assert.equal(t.initiative().status, "delivered");
  assert.equal(deliveredCount(t), 2);
  assert.equal(t.studio.ledger.query({ type: "delivery.group.published" }).length, 1);
  // asking again changes nothing: same group, no new delivery
  assert.equal((await t.studio.integration.processGroup(t.ini.id, [t.webBatch.id, t.apiBatch.id])).id, group.id);
  assert.equal(deliveredCount(t), 2);
});

test("a group is idempotent: the same batches always map to the same group", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const first = t.studio.integration.group(t.ini.id, [t.apiBatch.id, t.webBatch.id]);
  const again = t.studio.integration.group(t.ini.id, [t.webBatch.id, t.apiBatch.id]);
  assert.equal(first.id, again.id);
  assert.equal(Object.keys(t.studio.store.state.deliveryGroups).length, 1);
  assert.throws(() => t.studio.integration.group(t.ini.id, [t.apiBatch.id, t.apiBatch.id]), /distinct/);
  assert.throws(() => t.studio.integration.group(t.ini.id, [t.apiBatch.id], "carrier-pigeon" as any), /strategy/);
});

test("holding before publication prepares a batch without delivering it, and resuming publishes it", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const held = await t.studio.integration.process(t.apiBatch.id, undefined, { holdBeforePublish: true });
  assert.equal(held.state, "validated");
  assert.ok(held.pendingDelivery && held.validatedHead);
  assert.equal(refOf(t.apiPath, t.branch), undefined, "nothing is published while held");
  assert.equal(t.packageStates()[0] === "IntegrationQueued" || t.packageStates()[1] === "IntegrationQueued", true);
  await t.studio.integration.process(t.apiBatch.id, undefined, { holdBeforePublish: true }); // holding again is harmless
  assert.equal(refOf(t.apiPath, t.branch), undefined);
  await t.studio.integration.process(t.apiBatch.id);
  assert.equal(t.apiBatch.state, "published");
  assert.equal(refOf(t.apiPath, t.branch), t.apiBatch.acceptedHead);
  await t.studio.integration.process(t.apiBatch.id); // and publishing again is harmless
  assert.equal(deliveredCount(t), 1);
});

test("a failed check in one repository delivers nothing in either", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const engine = engineFor(t, { failWebCheck: () => true });
  const group = await engine.processGroup(t.ini.id, [t.apiBatch.id, t.webBatch.id]);
  assert.equal(group.state, "failed");
  assert.match(group.detail, /^web: the final check on the combined changes did not pass/);
  assert.doesNotMatch(group.detail, /Delivered to/);
  assert.equal(refOf(t.apiPath, t.branch), undefined, "the repository that was fine has no delivery branch");
  assert.equal(refOf(t.webPath, t.branch), undefined);
  assert.equal(deliveredCount(t), 0);
  assert.deepEqual(t.packageStates(), ["IntegrationQueued", "IntegrationQueued"]);
  assert.equal(t.apiBatch.state, "validated", "what did validate stays validated, so a retry is cheap");
  assert.equal(t.webBatch.state, "failed");
  assert.equal(t.studio.ledger.query({ type: "delivery.group.failed" }).length, 1);

  // the problem is fixed: trying again delivers both, reusing the batch that was already checked
  const validatedHead = t.apiBatch.validatedHead;
  const retry = await engineFor(t).processGroup(t.ini.id, [t.apiBatch.id, t.webBatch.id]);
  assert.equal(retry.id, group.id);
  assert.equal(retry.state, "published", retry.detail);
  assert.equal(t.apiBatch.acceptedHead, validatedHead);
  assert.ok(refOf(t.apiPath, t.branch) && refOf(t.webPath, t.branch));
  assert.equal(t.initiative().status, "delivered");
});

test("a batch left validated by a failed group does not block newer delivery to the same repository", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const group = await engineFor(t, { failWebCheck: () => true }).processGroup(t.ini.id, [t.apiBatch.id, t.webBatch.id]);
  assert.equal(group.state, "failed");
  assert.equal(t.apiBatch.state, "validated");
  // newer work for the api repository arrives as a batch of its own
  t.studio.store.mutate(s => { delete s.idempotency[`integration:${t.ini.id}:${t.apiBatch.changeSetIds[0]}`]; });
  const newer = t.studio.integration.enqueue(t.ini.id, t.apiBatch.changeSetIds);
  assert.notEqual(newer.id, t.apiBatch.id);
  await t.studio.integration.process(newer.id);
  assert.equal(newer.state, "published", newer.steps.map(step => step.detail).join("; "));
  assert.equal(refOf(t.apiPath, t.branch), newer.acceptedHead);
  assert.equal(t.apiBatch.state, "queued", "the stopped group's batch goes back to the queue instead of blocking");
  assert.equal(t.apiBatch.candidatePath, undefined);
});

test("a repository that cannot be published undoes the one that already was, and a retry delivers both", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const before = refOf(t.apiPath, "main");
  // a stray lock file on the web repository's delivery branch makes the final ref update fail
  const lock = join(t.webPath, ".git/refs/heads", `${t.branch}.lock`);
  mkdirSync(dirname(lock), { recursive: true }); writeFileSync(lock, "");
  let apiBranchDuringFailure: string | undefined;
  const group = await t.studio.integration.processGroup(t.ini.id, [t.apiBatch.id, t.webBatch.id]);
  apiBranchDuringFailure = refOf(t.apiPath, t.branch);
  assert.equal(group.state, "rolled-back", group.detail);
  assert.equal(apiBranchDuringFailure, undefined, "the first repository's branch was removed again");
  assert.equal(refOf(t.webPath, t.branch), undefined);
  assert.equal(refOf(t.apiPath, "main"), before, "the user's own branch was never touched");
  assert.match(group.detail, /^web could not be delivered/);
  assert.match(group.detail, /What had already been delivered was undone\.$/);
  assert.equal(t.apiBatch.state, "rolled-back");
  assert.equal(t.apiBatch.acceptedHead, undefined);
  const records = Object.values(t.studio.store.state.deliveries).filter(d => d.batchId === t.apiBatch.id);
  assert.deepEqual(records.map(d => d.outcome), ["rolled-back"], "the record is kept for audit");
  assert.deepEqual(t.packageStates(), ["IntegrationQueued", "IntegrationQueued"]);
  assert.notEqual(t.initiative().status, "delivered");
  const history = t.studio.store.state.packageStates[packageKey(t.plan.id, t.plan.packages[0].metadata.id)].history;
  assert.ok(history.some(h => h.to === "Delivered") && history.at(-1)!.to === "IntegrationQueued" && /undone/.test(history.at(-1)!.note ?? ""));
  assert.equal(t.studio.ledger.query({ type: "delivery.group.rolled_back" }).length, 1);
  assert.deepEqual(group.published, []);

  // the lock is gone: trying again delivers both, in the same group
  execFileSync("rm", ["-f", lock]);
  const retry = await t.studio.integration.processGroup(t.ini.id, [t.apiBatch.id, t.webBatch.id]);
  assert.equal(retry.id, group.id);
  assert.equal(retry.state, "published", retry.detail);
  assert.ok(refOf(t.apiPath, t.branch) && refOf(t.webPath, t.branch));
  assert.deepEqual(t.packageStates(), ["Delivered", "Delivered"]);
  assert.equal(t.initiative().status, "delivered");
  assert.equal(deliveredCount(t), 2);
  assert.equal(Object.values(t.studio.store.state.deliveries).filter(d => d.outcome === "rolled-back").length, 1);
});

test("undoing a local publication restores the branch to what it was before, and never overwrites someone else's commit", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const group = await t.studio.integration.processGroup(t.ini.id, [t.apiBatch.id, t.webBatch.id]);
  assert.equal(group.state, "published");
  const before = refOf(t.apiPath, "main")!;
  const record = Object.values(t.studio.store.state.deliveries).find(d => d.batchId === t.apiBatch.id)!;
  const undo = (published: boolean) => (t.studio.integration as any).undoPublication(t.apiBatch, record, published) as Promise<void>;
  // the branch existed before this delivery and pointed at the user's commit: undoing puts it back there
  record.undo = { previousRef: before };
  await undo(true);
  assert.equal(refOf(t.apiPath, t.branch), before);
  await undo(true); // already as it was: nothing to do
  assert.equal(refOf(t.apiPath, t.branch), before);
  // the branch has since moved elsewhere: leave it alone and say so
  const [, head] = record.ref!.split("@");
  execFileSync("git", ["-C", t.apiPath, "update-ref", `refs/heads/${t.branch}`, head, before]);
  execFileSync("git", ["-C", t.apiPath, "update-ref", `refs/heads/${t.branch}`, before, head]);
  record.undo = { previousRef: undefined };
  await assert.rejects(undo(true), /branch changed after delivery/);
  await undo(false); // for a publication that never landed this is expected and not an error
  assert.equal(refOf(t.apiPath, t.branch), before);
});

test("pull requests: the first draft is closed and its branch removed when the second cannot be created", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const github = new FakeGitHub(); github.failPublishAt = 2;
  const group = await engineFor(t, { publisher: github }).processGroup(t.ini.id, [t.apiBatch.id, t.webBatch.id], "pull-request");
  assert.equal(group.state, "rolled-back", group.detail);
  assert.match(group.detail, /^web could not be delivered: could not create draft pull request \(HTTP 503\)/);
  assert.deepEqual(github.log, ["publish api", "publish web", "rollback web", "rollback api"], "the failed one is checked for leftovers, then the first is undone");
  const first = github.rollbacks.find(r => r.target.repository === "api")!;
  assert.equal(first.number, 11);
  assert.equal(first.created, true);
  assert.equal(first.previous, undefined, "the branch did not exist before, so it is deleted rather than reset");
  assert.deepEqual(github.openPulls(), [], "no draft pull request is left open");
  assert.equal(github.branches.size, 0);
  const records = Object.values(t.studio.store.state.deliveries).filter(d => d.strategy === "pull-request");
  assert.deepEqual(records.map(d => d.outcome), ["rolled-back"]);
  assert.deepEqual(t.packageStates(), ["IntegrationQueued", "IntegrationQueued"]);
});

test("delivery order: patch files and local branches first, pull requests last", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const github = new FakeGitHub();
  let apiBranchWhenPullRequestOpened: string | undefined;
  github.beforePublish = () => { apiBranchWhenPullRequestOpened = refOf(t.apiPath, t.branch); };
  // the web repository delivers by pull request, the api repository by local branch; they are listed the other way round on purpose
  t.studio.store.mutate(() => { t.webBatch.deliveryStrategy = "pull-request"; });
  const group = await engineFor(t, { publisher: github }).processGroup(t.ini.id, [t.webBatch.id, t.apiBatch.id]);
  assert.equal(group.state, "published", group.detail);
  assert.deepEqual(group.published, [t.apiBatch.id, t.webBatch.id]);
  assert.ok(apiBranchWhenPullRequestOpened, "the local branch existed before the pull request was opened");
  assert.deepEqual(github.openPulls(), [11]);
});

test("a patch file written to a pinned folder is removed again when the group fails", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const folder = join(DATA, `patch-folder-${++counter}`);
  mkdirSync(folder);
  const destination = await t.studio.registerRepository(folder, "patches", {});
  assert.equal(destination.kind, "directory");
  t.studio.store.mutate(s => {
    for (const w of s.plans[t.plan.id].packages) if (w.spec.repositories[0].id === t.api.id) w.spec.target = { repositoryId: destination.id };
    delete (s.plans[t.plan.id] as any).approvedDigest;
  });
  const lock = join(t.webPath, ".git/refs/heads", `${t.branch}.lock`);
  mkdirSync(dirname(lock), { recursive: true }); writeFileSync(lock, "");
  const group = await t.studio.integration.processGroup(t.ini.id, [t.apiBatch.id, t.webBatch.id]);
  assert.equal(group.state, "rolled-back", group.detail);
  assert.equal(existsSync(join(folder, `${t.apiBatch.id.toLowerCase()}.patch`)), false, "the patch file this delivery created is gone");
  assert.equal(t.apiBatch.state, "rolled-back");
  // trying again leaves the file in place
  execFileSync("rm", ["-f", lock]);
  const retry = await t.studio.integration.processGroup(t.ini.id, [t.apiBatch.id, t.webBatch.id]);
  assert.equal(retry.state, "published", retry.detail);
  assert.equal(existsSync(join(folder, `${t.apiBatch.id.toLowerCase()}.patch`)), true);
});

test("if something cannot be undone the group says exactly what is left, and is never called rolled back", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const github = new FakeGitHub();
  // after the api branch is published, somebody commits to it; then the web pull request fails
  let moved: string | undefined;
  github.failPublishAt = 1;
  github.beforePublish = () => {
    const head = refOf(t.apiPath, t.branch)!;
    const tree = gitOut(t.apiPath, "rev-parse", `${head}^{tree}`);
    moved = gitOut(t.apiPath, "-c", "user.name=t", "-c", "user.email=t@t.test", "commit-tree", tree, "-p", head, "-m", "someone else");
    execFileSync("git", ["-C", t.apiPath, "update-ref", `refs/heads/${t.branch}`, moved, head]);
  };
  t.studio.store.mutate(() => { t.webBatch.deliveryStrategy = "pull-request"; });
  const group = await engineFor(t, { publisher: github }).processGroup(t.ini.id, [t.apiBatch.id, t.webBatch.id]);
  assert.equal(group.state, "partial", group.detail);
  assert.match(group.detail, /web could not be delivered/);
  assert.match(group.detail, /could not be undone and needs cleaning up by hand: api: the branch devstudio\/delivery\/init-[a-z0-9]+ still has the delivered commit \(the branch changed after delivery/);
  assert.doesNotMatch(group.detail, /What had already been delivered was undone/);
  assert.equal(refOf(t.apiPath, t.branch), moved, "someone else's commit is never thrown away");
  assert.equal(t.apiBatch.state, "published", "what is still out there is still reported as delivered");
  assert.deepEqual(group.published, [t.apiBatch.id]);
  assert.notEqual(t.initiative().status, "delivered");
  assert.equal((t.studio.ledger.query({ type: "delivery.group.rolled_back" })[0].payload as { state: string }).state, "partial", "the event never claims a clean rollback");

  // a pull request that cannot be closed is reported the same way
  const t2 = await twoRepositoryTask();
  const down = new FakeGitHub(); down.failPublishAt = 2; down.failRollback = true;
  const g2 = await engineFor(t2, { publisher: down }).processGroup(t2.ini.id, [t2.apiBatch.id, t2.webBatch.id], "pull-request");
  assert.equal(g2.state, "partial", g2.detail);
  assert.match(g2.detail, /api: the draft pull request #11 and its branch on GitHub may still exist \(GitHub is unreachable\)/);
  assert.match(g2.detail, /web: the draft pull request and its branch on GitHub may still exist/);
  assert.equal(t2.apiBatch.state, "published");
});

test("a publisher that cannot undo is reported honestly rather than ignored", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const github = new FakeGitHub(); github.failPublishAt = 2;
  const publisher: PullRequestPublisher = { target: p => github.target(p), publish: r => github.publish(r) };
  const group = await engineFor(t, { publisher }).processGroup(t.ini.id, [t.apiBatch.id, t.webBatch.id], "pull-request");
  assert.equal(group.state, "partial");
  assert.match(group.detail, /the pull-request publisher cannot undo a delivery/);
});

test("after a restart a group that was publishing is finished, not forgotten", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const { integration } = t.studio;
  for (const batch of [t.apiBatch, t.webBatch]) await integration.process(batch.id, undefined, { holdBeforePublish: true });
  const group = integration.group(t.ini.id, [t.apiBatch.id, t.webBatch.id]);
  await integration.process(t.apiBatch.id); // api is out, web is not: the controller dies here
  t.studio.store.mutate(() => { group.state = "publishing"; group.published = [t.apiBatch.id]; });
  assert.equal(refOf(t.webPath, t.branch), undefined);
  t.studio.store.flush = () => {}; // the old controller can no longer persist anything

  const next = await createPlatform({ dataDir: t.dataDir });
  const notes = await next.groupsResumed;
  assert.deepEqual(notes.map(n => n.replace(/^\S+: /, "")), ["resumed delivery"]);
  const resumed = next.store.state.deliveryGroups[group.id];
  assert.equal(resumed.state, "published", resumed.detail);
  assert.ok(refOf(t.apiPath, t.branch) && refOf(t.webPath, t.branch));
  assert.equal(deliveredCount({ studio: next } as Task), 2);
  assert.equal(next.store.state.initiatives[t.ini.id].status, "delivered");
  assert.equal(next.ledger.query({ type: "delivery.group.published" }).length, 1);
});

test("after a restart in the middle of an undo, the undo is finished", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const { integration } = t.studio;
  for (const batch of [t.apiBatch, t.webBatch]) await integration.process(batch.id, undefined, { holdBeforePublish: true });
  const group = integration.group(t.ini.id, [t.apiBatch.id, t.webBatch.id]);
  await integration.process(t.apiBatch.id);
  t.studio.store.mutate(() => { group.state = "publishing"; group.published = [t.apiBatch.id]; group.rollingBack = true; group.detail = "web could not be delivered: HTTP 503."; });
  t.studio.store.flush = () => {};
  const next = await createPlatform({ dataDir: t.dataDir });
  assert.deepEqual((await next.groupsResumed).map(n => n.replace(/^\S+: /, "")), ["resumed undo"]);
  const resumed = next.store.state.deliveryGroups[group.id];
  assert.equal(resumed.state, "rolled-back", resumed.detail);
  assert.equal(refOf(t.apiPath, t.branch), undefined);
  assert.equal(next.store.state.batches[t.apiBatch.id].state, "rolled-back");
});

test("after a restart a group that was only preparing delivered nothing and says so", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const group = t.studio.integration.group(t.ini.id, [t.apiBatch.id, t.webBatch.id]);
  assert.equal(group.state, "preparing");
  t.studio.store.flush = () => {};
  const next = await createPlatform({ dataDir: t.dataDir });
  await next.groupsResumed;
  const after = next.store.state.deliveryGroups[group.id];
  assert.equal(after.state, "failed");
  assert.match(after.detail, /restarted/);
  const summary = summarizeInitiative(next.store.state.initiatives[t.ini.id], { state: next.store.state, readiness: () => [], interactions: () => [] });
  assert.equal(summary.nextAction?.label, "Try delivering again");
});

test("the delivery routes treat several repositories as one group, and a retry never bypasses it", { timeout: 240_000 }, async () => {
  const t = await twoRepositoryTask();
  const app = Fastify();
  await registerRoutes(app, t.studio);
  const lock = join(t.webPath, ".git/refs/heads", `${t.branch}.lock`);
  mkdirSync(dirname(lock), { recursive: true }); writeFileSync(lock, "");
  const enqueue = await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: t.ini.id } });
  assert.equal(enqueue.statusCode, 200, enqueue.body);
  const batches = enqueue.json<{ id: string; groupId?: string }[]>();
  assert.equal(batches.length, 2);
  assert.ok(batches[0].groupId && batches[0].groupId === batches[1].groupId, "each batch carries the group id");
  await waitFor(() => ["rolled-back", "failed", "published"].includes(t.studio.store.state.deliveryGroups[batches[0].groupId!].state), 120_000);
  const groups = (await app.inject({ method: "GET", url: "/api/integration/groups" })).json<{ id: string; state: string; batchIds: string[]; detail: string }[]>();
  assert.equal(groups.length, 1);
  assert.equal(groups[0].state, "rolled-back");
  assert.equal(refOf(t.apiPath, t.branch), undefined);

  // the summary says plainly that nothing was delivered and offers one way forward
  const summary = (await app.inject({ method: "GET", url: `/api/initiatives/${t.ini.id}/summary` })).json<any>();
  const failed = summary.attention.find((a: any) => a.kind === "integration-failed");
  assert.match(failed.text, /^Nothing was delivered\. web could not be delivered/);
  assert.match(summary.headline, /Nothing was delivered/);
  assert.equal(summary.nextAction.label, "Try delivering again");
  assert.equal(summary.nextAction.endpoint, "/api/integration/enqueue");

  // retrying one batch of the group re-runs the whole group
  execFileSync("rm", ["-f", lock]);
  const retry = await app.inject({ method: "POST", url: `/api/delivery/${batches[1].id}/publish`, payload: {} });
  assert.equal(retry.statusCode, 200, retry.body);
  assert.equal(retry.json<any>().id, batches[0].groupId);
  await waitFor(() => t.studio.store.state.deliveryGroups[batches[0].groupId!].state === "published", 120_000);
  assert.ok(refOf(t.apiPath, t.branch) && refOf(t.webPath, t.branch));
  await app.close();
});

test("one repository is delivered exactly as before: no group, one batch", { timeout: 240_000 }, async () => {
  const dataDir = join(DATA, `platform-${++counter}`);
  const studio = await createPlatform({ dataDir, reconcile: false });
  const repo = await studio.registerRepository(makeRepo("solo", { "src/version.js": "export const v = 1;\n", "test/version.test.js": noopTest }), "solo", {});
  await studio.inspectRepository(repo.id);
  const ini = await studio.createInitiative("Add health", "Add a health helper", [repo.id], "feature");
  const plan = await studio.planInitiative(ini.id);
  const [work] = plan.packages;
  work.spec.execution.preferredHarness = "fixture"; work.spec.execution.fallbackHarnesses = ["fixture"];
  work.spec.execution.fixture = { edits: [{ path: "src/health.js", content: "export const health = () => 'ok';\n" }] }; work.spec.scope = { writable: ["src/health.js"], protected: [] };
  studio.approvePlan(plan.id);
  await studio.engine.dispatch(plan.id, work.metadata.id, { network: "approved-registry" });
  await waitFor(() => studio.store.state.packageStates[packageKey(plan.id, work.metadata.id)]?.state === "IntegrationQueued", 120_000);
  const app = Fastify();
  await registerRoutes(app, studio);
  const res = await app.inject({ method: "POST", url: "/api/integration/enqueue", payload: { initiativeId: ini.id } });
  const batch = res.json<{ id: string; groupId?: string }>();
  assert.equal(Array.isArray(batch), false, "a single repository still returns the one batch");
  assert.equal(batch.groupId, undefined);
  await waitFor(() => studio.store.state.batches[batch.id].state === "published", 120_000);
  assert.deepEqual(studio.store.state.deliveryGroups, {});
  assert.ok(refOf(studio.store.state.repositories[repo.id].path, `devstudio/delivery/${ini.id.toLowerCase()}`));
  assert.equal(studio.store.state.initiatives[ini.id].status, "delivered");
  assert.equal(readFileSync(join(dataDir, "operational.json"), "utf8").includes("\"deliveryGroups\""), true, "the empty collection is persisted");
  await app.close();
});

test("pull requests open only after every repository's branch is up, so nobody hears about a delivery that falls over", { timeout: 240_000 }, async () => {
  const ok = await twoRepositoryTask();
  const github = new StagedGitHub();
  const group = await engineFor(ok, { publisher: github }).processGroup(ok.ini.id, [ok.apiBatch.id, ok.webBatch.id], "pull-request");
  assert.equal(group.state, "published", group.detail);
  assert.deepEqual(github.log, ["push api", "push web", "publish api", "publish web"]);
  assert.deepEqual(github.openPulls().length, 2);
  const records = Object.values(ok.studio.store.state.deliveries).filter(d => d.strategy === "pull-request" && d.outcome === "created");
  assert.ok(records.every(r => r.pullRequest?.number && r.undo?.createdPullRequest === true), "each record carries its pull request");

  // the second branch cannot be pushed: no pull request was ever opened, and the first branch is removed again
  const failedPush = await twoRepositoryTask();
  const g2 = new StagedGitHub(); g2.failPushAt = 2;
  const out = await engineFor(failedPush, { publisher: g2 }).processGroup(failedPush.ini.id, [failedPush.apiBatch.id, failedPush.webBatch.id], "pull-request");
  assert.equal(out.state, "rolled-back", out.detail);
  assert.deepEqual(g2.log, ["push api", "push web", "rollback web", "rollback api"]);
  assert.equal(g2.pulls.size, 0, "no pull request was ever opened");
  assert.equal(g2.branches.size, 0);

  // a pull request cannot be opened for the second repository: the first is closed and both branches go
  const failedOpen = await twoRepositoryTask();
  const g3 = new StagedGitHub(); g3.failPublishAt = 2;
  const late = await engineFor(failedOpen, { publisher: g3 }).processGroup(failedOpen.ini.id, [failedOpen.apiBatch.id, failedOpen.webBatch.id], "pull-request");
  assert.equal(late.state, "rolled-back", late.detail);
  assert.match(late.detail, /^web could not be delivered: could not create draft pull request/);
  assert.deepEqual(g3.log, ["push api", "push web", "publish api", "publish web", "rollback web", "rollback api"]);
  assert.deepEqual(g3.openPulls(), []);
  assert.equal(g3.branches.size, 0);
  assert.deepEqual(failedOpen.packageStates(), ["IntegrationQueued", "IntegrationQueued"]);
});
