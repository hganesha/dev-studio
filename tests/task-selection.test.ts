import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { checkedGit } from "../packages/common/fsutil.ts";
import type { ExecutionPlan } from "../packages/contracts/index.ts";

test("task source, folder and distinct Git destination are pinned through verified delivery", { timeout: 90_000 }, async t => {
  process.env.DEVSTUDIO_FOLDER_ROOT = DATA;
  const studio = await createPlatform({ dataDir: DATA });
  const app = Fastify();
  const token = (role: string) => "synthetic_task_selection_credential_" + role;
  installAccess(app, parseCredentials(["admin", "operator"].map(role => ({ id: role, role, token: token(role) }))));
  await registerRoutes(app, studio);
  t.after(() => app.close());
  const call = (url: string, payload?: object, role = "admin") => app.inject({
    method: payload ? "POST" : "GET", url, headers: { authorization: "Bearer " + token(role) }, payload,
  });
  const makeRepo = async (name: string, message: string, extra?: string) => {
    const path = join(DATA, name);
    mkdirSync(join(path, "service"), { recursive: true });
    await checkedGit(path, "init", "-q", "-b", "main");
    writeFileSync(join(path, "service", "value.txt"), message);
    if (extra) writeFileSync(join(path, extra), "owned by target\n");
    await commit(path);
    return path;
  };
  const sourcePath = await makeRepo("source", "from main\n");
  await checkedGit(sourcePath, "switch", "-qc", "experiment/source");
  writeFileSync(join(sourcePath, "service", "value.txt"), "from branch\n");
  await commit(sourcePath);
  const sourceCommit = await checkedGit(sourcePath, "rev-parse", "HEAD");
  await checkedGit(sourcePath, "switch", "-q", "main");
  const sourceHead = await checkedGit(sourcePath, "rev-parse", "HEAD");

  const targetPath = await makeRepo("target", "from branch\n", "target-only.txt");
  await checkedGit(targetPath, "branch", "review/destination");
  const targetHead = await checkedGit(targetPath, "rev-parse", "HEAD");
  const listing = await call("/api/local-folders/browse", {});
  assert.equal(listing.statusCode, 200, listing.body);
  assert.ok(listing.json().folders.some((item: { name: string }) => item.name === "source"));
  assert.equal((await call("/api/local-folders/browse", {}, "operator")).statusCode, 403);
  assert.equal((await call("/api/local-folders/browse", { path: "/" })).statusCode, 400);
  const source = (await call("/api/repositories/register", { path: sourcePath })).json();
  const target = (await call("/api/repositories/register", { path: targetPath })).json();
  const options = (await call("/api/repositories/" + source.id + "/source-options?branch=experiment%2Fsource")).json();
  assert.deepEqual(options.branches, ["experiment/source", "main"]);
  assert.ok(options.folders.includes("service"));

  const draft = await call("/api/initiatives", {
    title: "Change selected service", repositoryIds: [source.id], workflow: "feature",
    checks: { test: "grep -q converted service/value.txt" }, sources: { [source.id]: { branch: "experiment/source", folder: "service" } },
    target: { repositoryId: target.id, branch: "review/destination" },
  });
  assert.equal(draft.statusCode, 200, draft.body);
  const planned = await call("/api/initiatives/" + draft.json().id + "/plan", {});
  assert.equal(planned.statusCode, 200, planned.body);
  const plan = studio.store.state.plans[planned.json<ExecutionPlan>().id];
  const wp = plan.packages[0];
  assert.equal(wp.spec.repositories[0].baseline, sourceCommit);
  assert.deepEqual(wp.spec.scope.writable, ["service/**"]);
  assert.equal(wp.spec.target?.expectedHead, targetHead);
  wp.spec.execution.fixture = { stepDelayMs: 10, edits: [{ path: "service/value.txt", content: "converted\n" }] };
  studio.approvePlan(plan.id);
  const work = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture", runnerId: studio.local.runnerId });
  await waitFor(() => ["Failed", "Succeeded"].includes(work.state), 20_000, 25);
  assert.equal(work.state, "Succeeded", work.error);
  assert.equal(work.sourceBaseline, sourceCommit);
  const batch = studio.integration.enqueue(plan.initiativeId, [work.changeSetId!]);
  await studio.integration.process(batch.id);
  assert.equal(batch.state, "published", JSON.stringify(batch.steps));
  assert.equal(await checkedGit(targetPath, "show", "review/destination:service/value.txt"), "converted");
  assert.equal(await checkedGit(targetPath, "show", "review/destination:target-only.txt"), "owned by target");
  assert.equal(await checkedGit(targetPath, "rev-parse", "HEAD"), targetHead);
  assert.equal(await checkedGit(sourcePath, "rev-parse", "HEAD"), sourceHead);
  assert.equal(await checkedGit(sourcePath, "status", "--porcelain"), "");
  assert.equal(await checkedGit(targetPath, "status", "--porcelain"), "");

  const emptyPath = join(DATA, "new-project");
  const folderPath = join(DATA, "verified-patches");
  mkdirSync(emptyPath);
  mkdirSync(folderPath);
  const empty = (await call("/api/repositories/register", { path: emptyPath })).json();
  const folder = (await call("/api/repositories/register", { path: folderPath })).json();
  const green = await studio.createInitiative("Greenfield app", "Create text app", [empty.id], "bootstrap", {
    test: "test -f app.txt",
  }, undefined, undefined, { repositoryId: folder.id });
  const greenPlan = await studio.planInitiative(green.id);
  greenPlan.packages[0].spec.execution.fixture = { stepDelayMs: 10, edits: [{ path: "app.txt", content: "greenfield\n" }] };
  studio.approvePlan(greenPlan.id);
  const run = await studio.engine.dispatch(greenPlan.id, greenPlan.packages[0].metadata.id, { harness: "fixture", runnerId: studio.local.runnerId });
  await waitFor(() => ["Failed", "Succeeded"].includes(run.state), 20_000, 25);
  assert.equal(run.state, "Succeeded", run.error);
  const exported = studio.integration.enqueue(green.id, [run.changeSetId!]);
  await studio.integration.process(exported.id);
  assert.equal(exported.state, "published", JSON.stringify(exported.steps));
  const delivered = Object.values(studio.store.state.deliveries).find(item => item.batchId === exported.id);
  const patch = join(realpathSync(folderPath), exported.id.toLowerCase() + ".patch");
  assert.equal(delivered?.destinationPath, patch);
  assert.match(readFileSync(patch, "utf8"), /\+greenfield/);
  assert.ok(!existsSync(join(emptyPath, "app.txt")));
});

async function commit(path: string) {
  await checkedGit(path, "add", ".");
  await checkedGit(path, "-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
}
