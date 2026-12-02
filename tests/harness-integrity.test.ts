import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { checkedGit, git } from "../packages/common/fsutil.ts";
import { IntegrationEngine } from "../packages/integration-engine/integration.ts";
import { createTreeVerifier } from "../packages/verification-engine/runtime.ts";
import { packageKey } from "../packages/persistence/store.ts";

const terminal = (state: string) => ["Succeeded", "Failed", "Cancelled"].includes(state);
const waitForAttempt = (ex: { state: string }) => waitFor(() => terminal(ex.state), 15_000, 30);
const seed = async (name: string, files: Record<string, string>) => {
  const path = join(DATA, name);
  mkdirSync(path);
  await checkedGit(path, "init", "-q", "-b", "main");
  for (const [file, content] of Object.entries(files)) writeFileSync(join(path, file), content);
  if (Object.keys(files).length) {
    await checkedGit(path, "add", "-A");
    await checkedGit(path, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "baseline");
  }
  return path;
};

test("pinned fix and read-only review deliver different evidence without changing the source checkout", async () => {
  const p = await createPlatform({ dataDir: DATA });
  const source = await seed("pilot", {
    "money.js": "exports.total = (a, b) => a - b;\n",
    "test.cjs": "const { total } = require('./money.js'); if (total(4, 3) !== 7) throw Error('wrong-total');\n",
  });
  const config = readFileSync(join(source, ".git/config"), "utf8");
  process.env.STUDIO_TEST_CONTROLLER_ONLY = "private-controller-value";
  const repo = await p.registerRepository(source);
  const checks = { probe: "node test.cjs", expectedFailure: "wrong-total", test: 'test -z "$STUDIO_TEST_CONTROLLER_ONLY" && node test.cjs' };
  const fix = await p.createInitiative("Fix total", "Repair the total calculation", [repo.id], "fix", checks);
  const fixPlan = await p.planInitiative(fix.id);
  const firstPlanState = p.store.state.packageStates[packageKey(fixPlan.id, "WP-01")];
  const review = await p.createInitiative("Review total", "Review the calculation and tests", [repo.id], "review");
  const reviewPlan = await p.planInitiative(review.id);
  const revised = await p.planInitiative(review.id);
  assert.equal(revised.packages[0].metadata.revision, 2);
  assert.notEqual(p.store.state.packageStates[packageKey(reviewPlan.id, "WP-01")], firstPlanState);

  const work = fixPlan.packages[0];
  work.spec.execution.fixture = { stepDelayMs: 10, edits: [{ path: "money.js", content: "exports.total = (a, b) => a + b;\n" }] };
  reviewPlan.packages[0].spec.execution.fixture = { stepDelayMs: 10, report: {
    reviewedPaths: ["money.js", "test.cjs"],
    findings: [{ path: "money.js", line: 1, severity: "medium", summary: "Totals subtract their second operand.", evidence: "a - b" }],
  } };
  p.approvePlan(fixPlan.id);
  p.approvePlan(reviewPlan.id);
  const fixRun = await p.engine.dispatch(fixPlan.id, "WP-01", { harness: "fixture" });
  const reviewRun = await p.engine.dispatch(reviewPlan.id, "WP-01", { harness: "fixture" });
  await Promise.all([waitForAttempt(fixRun), waitForAttempt(reviewRun)]);
  delete process.env.STUDIO_TEST_CONTROLLER_ONLY;
  assert.equal(fixRun.state, "Succeeded", fixRun.error);
  assert.equal(reviewRun.state, "Succeeded", reviewRun.error);
  assert.equal(p.store.state.packageStates[packageKey(revised.id, "WP-01")].state, "Planned");
  const evidence = p.artifacts.getJson<any>(fixRun.evidenceRef!);
  const regression = p.artifacts.getJson<any>(evidence.workflowEvidence.uri);
  assert.equal(regression.verifier, "regression@1");
  assert.equal(regression.baseline.code, 1);
  assert.equal(regression.candidate.code, 0);
  assert.match(readFileSync(join(DATA, "workspaces", fixRun.workspaceId!, ".devstudio/TASK.md"), "utf8"), /Approved procedures[\s\S]*workflow\.fix@1\.0\.0/);
  assert.equal(reviewRun.changeSetId, undefined);
  assert.deepEqual(p.artifacts.getJson<any>(reviewRun.evidenceRef!).changedFiles, []);
  assert.equal(p.artifacts.getJson<any>(reviewRun.reportRef!).findings[0].evidence, "a - b");
  assert.equal(p.store.state.packageStates[packageKey(reviewPlan.id, "WP-01")].state, "Delivered");
  assert.equal(Object.values(p.store.state.deliveries).find(d => d.executionId === reviewRun.executionId)?.strategy, "findings-report");
  const api = Fastify();
  await registerRoutes(api, p);
  try {
    const response = await api.inject({ url: `/api/executions/${reviewRun.executionId}` });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().report.findings[0].evidence, "a - b");
  } finally {
    await api.close();
  }
  const batch = p.integration.enqueue(fix.id, [fixRun.changeSetId!]);
  await p.integration.process(batch.id);
  assert.equal(batch.state, "published");
  assert.match(await checkedGit(source, "show", `${batch.acceptedHead}:money.js`), /a \+ b/);
  assert.match(await checkedGit(source, "show", "HEAD:money.js"), /a - b/);
  assert.equal(readFileSync(join(source, ".git/config"), "utf8"), config);
});

test("failed and overlapping batches cannot contaminate publication", async () => {
  const p = await createPlatform({ dataDir: DATA });
  const source = await seed("atomic", { "base.txt": "baseline\n" });
  const repo = await p.registerRepository(source);
  const ini = await p.createInitiative("Add files", "Deliver independently verified changes", [repo.id], "feature", { test: "true" });
  const plan = await p.planInitiative(ini.id);
  const original = plan.packages[0];
  const make = (id: string, name: string) => ({
    ...original, metadata: { ...original.metadata, id }, spec: { ...original.spec, scope: { writable: [name], protected: [] },
      execution: { ...original.spec.execution, fixture: { stepDelayMs: 10, edits: [{ path: name, content: name }] } } },
  });
  plan.packages.splice(0, 1, make("WP-01", "rejected.txt"), make("WP-02", "accepted.txt"));
  p.approvePlan(plan.id);
  const rejected = await p.engine.dispatch(plan.id, "WP-01", { harness: "fixture" });
  const accepted = await p.engine.dispatch(plan.id, "WP-02", { harness: "fixture" });
  await Promise.all([waitForAttempt(rejected), waitForAttempt(accepted)]);
  assert.equal(rejected.state, "Succeeded", rejected.error);
  assert.equal(accepted.state, "Succeeded", accepted.error);
  const verifyTree = createTreeVerifier(p.runtimes);
  let failAggregate = true;
  const integration = new IntegrationEngine(p.store, p.ledger, p.artifacts, async (path, head, env, command) =>
    verifyTree(path, head, env, failAggregate ? "exit 19" : command));
  const bad = integration.enqueue(ini.id, [rejected.changeSetId!]);
  const good = integration.enqueue(ini.id, [accepted.changeSetId!]);
  const branch = `devstudio/delivery/${ini.id.toLowerCase()}`;
  const pending = integration.process(bad.id);
  await assert.rejects(integration.process(good.id), /another batch is integrating/);
  await pending;
  assert.equal(bad.state, "failed");
  assert.notEqual((await git(source, "rev-parse", "--verify", branch)).code, 0);
  failAggregate = false;
  await integration.process(good.id);
  assert.equal(good.state, "published");
  assert.equal(await checkedGit(source, "ls-tree", "-r", "--name-only", branch), "accepted.txt\nbase.txt");
  await integration.process(bad.id);
  assert.equal(bad.state, "published");
  assert.equal(bad.baseHead, good.acceptedHead);
  assert.equal(await checkedGit(source, "ls-tree", "-r", "--name-only", branch), "accepted.txt\nbase.txt\nrejected.txt");
});

test("unborn and directory snapshots hydrate approved content", async () => {
  const p = await createPlatform({ dataDir: DATA });
  const empty = await seed("unborn", {});
  const repo = await p.registerRepository(empty);
  const ini = await p.createInitiative("Build a CLI", "Print hello", [repo.id], "bootstrap", { test: 'test "$(node app.cjs)" = hello' });
  const plan = await p.planInitiative(ini.id);
  plan.packages[0].spec.execution.fixture = { stepDelayMs: 10, edits: [{ path: "app.cjs", content: "console.log('hello');\n" }] };
  p.approvePlan(plan.id);
  const run = await p.engine.dispatch(plan.id, "WP-01", { harness: "fixture" });
  await waitForAttempt(run);
  assert.equal(run.state, "Succeeded", run.error);
  const batch = p.integration.enqueue(ini.id, [run.changeSetId!]);
  await p.integration.process(batch.id);
  assert.equal(batch.state, "published");
  assert.notEqual((await git(empty, "rev-parse", "--verify", "HEAD")).code, 0);
  assert.match(await checkedGit(empty, "show", `${batch.acceptedHead}:app.cjs`), /console\.log/);

  const directory = join(DATA, "nongit");
  mkdirSync(directory);
  writeFileSync(join(directory, "note.txt"), "approved");
  const folder = await p.registerRepository(directory);
  const snapshot = await p.snapshotRepository(folder.id);
  writeFileSync(join(directory, "note.txt"), "changed after approval");
  const workspace = await p.workspaces.create(folder, snapshot, "test");
  assert.equal(readFileSync(join(workspace.path, "note.txt"), "utf8"), "approved");
});

test("a contract gate requires approval of the exact schema in the current plan revision", async () => {
  const p = await createPlatform({ dataDir: DATA });
  const source = await seed("contract", { "schema.json": '{"type":"number"}\n' });
  const repo = await p.registerRepository(source);
  const ini = await p.createInitiative("Use a schema", "Wire a consumer to the declared schema", [repo.id], "feature", { test: "true" });
  const plan = await p.planInitiative(ini.id);
  const w = plan.packages[0];
  const schema = "schema.json";
  plan.solutionDesign.contracts.push(schema);
  w.spec.dependencies.push({ package: "schema-owner", condition: "contract.approved", contract: schema });
  w.spec.execution.fixture = { stepDelayMs: 10, edits: [{ path: "consumer.js", content: "export const consumer = true;\n" }] };
  p.approvePlan(plan.id);
  await assert.rejects(p.engine.dispatch(plan.id, w.metadata.id, { harness: "fixture" }), /contract approval pending/);
  assert.equal(Object.values(p.store.state.executions).some(ex => ex.planId === plan.id), false);
  writeFileSync(join(source, schema), '{"type":"string"}\n');
  const approval = await p.approveContract(plan.id, schema);
  const approved = p.artifacts.getJson<any>(approval.artifactRef);
  assert.equal(approved.files[0].contents.trim(), '{"type":"number"}');
  const ex = await p.engine.dispatch(plan.id, w.metadata.id, { harness: "fixture" });
  await waitForAttempt(ex);
  assert.equal(ex.state, "Succeeded", ex.error);
  assert.equal(ex.dependencyInputs?.[0].digest, approval.digest);
  const dependency = join(DATA, "workspaces", ex.workspaceId!, ".devstudio", `dependency-${approval.artifactRef.split("/").at(-1)}.json`);
  assert.equal(JSON.parse(readFileSync(dependency, "utf8")).files[0].contents.trim(), '{"type":"number"}');

  const revision = await p.planInitiative(ini.id);
  revision.solutionDesign.contracts.push(schema);
  revision.packages[0].spec.dependencies = [...w.spec.dependencies];
  p.approvePlan(revision.id);
  assert.match(p.engine.readiness(revision.id)[0].reasons.join(), /contract approval pending/);
});

test("read-only reviews accept clean reports and deny filesystem writes", async () => {
  const p = await createPlatform({ dataDir: DATA });
  const source = await seed("read-only", { "note.txt": "approved\n" });
  const repo = await p.registerRepository(source, undefined, { readOnly: true });
  const conf = readFileSync(join(source, ".git/config"), "utf8");
  const draft = await p.createInitiative("Implement something", "Add code", [repo.id], "feature", { test: "true" });
  await assert.rejects(p.planInitiative(draft.id), /read-only/);
  const ini = await p.createInitiative("Review note", "Review the note", [repo.id], "review");
  const report = { reviewedPaths: ["note.txt"], findings: [] };
  const clean = await p.planInitiative(ini.id);
  clean.packages[0].spec.execution.fixture = { stepDelayMs: 10, report };
  p.approvePlan(clean.id);
  const good = await p.engine.dispatch(clean.id, "WP-01", { harness: "fixture" });
  await waitForAttempt(good);
  assert.equal(good.state, "Succeeded", good.error);
  assert.deepEqual(p.artifacts.getJson<any>(good.reportRef!).findings, []);
  const bad = await p.planInitiative(ini.id);
  bad.packages[0].spec.execution.maxAttempts = 1;
  bad.packages[0].spec.execution.fixture = { stepDelayMs: 10, report, violateScope: "note.txt" };
  p.approvePlan(bad.id);
  const forbidden = await p.engine.dispatch(bad.id, "WP-01", { harness: "fixture" });
  await waitForAttempt(forbidden);
  assert.equal(forbidden.state, "Failed");
  assert.equal(forbidden.reportRef, undefined);
  assert.equal(forbidden.changeSetId, undefined);
  assert.equal(readFileSync(join(DATA, "workspaces", forbidden.workspaceId!, "note.txt"), "utf8"), "approved\n");
  assert.equal(readFileSync(join(source, ".git/config"), "utf8"), conf);
});
