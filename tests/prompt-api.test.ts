import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Fastify from "fastify";
import { ROOT, checkedGit } from "../packages/common/fsutil.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { installAccess, parseCredentials } from "../apps/control-plane/src/access.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { lineDiff, PROMPT_IDS, PromptRegistry, PromptStore, validateTemplate } from "../packages/prompts/index.ts";
import type { ExecutionAttempt, ExecutionEvidence } from "../packages/contracts/index.ts";

type Studio = Awaited<ReturnType<typeof createPlatform>>;
const golden = (name: string) => readFileSync(resolve(ROOT, "tests/golden/prompts", `${name}.txt`), "utf8");
const finished = (ex: ExecutionAttempt) => ["Succeeded", "Failed", "Cancelled"].includes(ex.state);

async function studioApp(name: string) {
  const studio = await createPlatform({ dataDir: join(DATA, name), reconcile: false });
  const app = Fastify();
  await registerRoutes(app, studio);
  return { studio, app };
}

async function dispatchBootstrap(studio: Studio, name: string) {
  const source = join(DATA, name);
  mkdirSync(source);
  await checkedGit(source, "init", "-q", "-b", "main");
  const repository = await studio.registerRepository(source);
  const initiative = await studio.createInitiative("Bootstrap tool", "Print a fixture response", [repository.id], "bootstrap", { test: "test -f app.cjs" });
  const plan = await studio.planInitiative(initiative.id);
  const wp = plan.packages[0];
  wp.spec.execution.maxAttempts = 1;
  wp.spec.execution.fixture = { stepDelayMs: 20, edits: [{ path: "app.cjs", content: "console.log('ok');\n" }] };
  studio.approvePlan(plan.id);
  const ex = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture" });
  await waitFor(() => finished(ex), 60_000, 20);
  assert.equal(ex.state, "Succeeded", ex.error);
  return { ex, task: readFileSync(join(studio.dataDir, "workspaces", ex.workspaceId!, ".devstudio", "TASK.md"), "utf8") };
}

test("every seed passes save-time validation, so the variable schema covers what the templates use", () => {
  const registry = new PromptRegistry();
  for (const id of PROMPT_IDS) {
    const seed = registry.prompt(id);
    assert.deepEqual(validateTemplate(registry, id, seed.body, seed.params), [], id);
  }
});

test("list, detail and render: previews use the same sample contexts as the golden snapshots", async () => {
  const { app } = await studioApp("prompt-api-read");
  const list = (await app.inject({ method: "GET", url: "/api/prompts" })).json();
  assert.deepEqual(list.map((p: any) => p.id).sort(), [...PROMPT_IDS].sort());
  assert.ok(list.every((p: any) => p.active === 0 && !p.modified && !p.stale && p.revisions === 1));
  const detail = (await app.inject({ method: "GET", url: "/api/prompts/dispatch.task-brief" })).json();
  assert.deepEqual(detail.requiredPartials, ["brief.scope", "brief.deliverable", "brief.rules"]);
  assert.ok(detail.partials["brief.rules"].locked);
  assert.ok(detail.variables.some((v: any) => v.name === "retryNote"));
  assert.ok(detail.samples.some((s: any) => s.name === "shared-step"));
  assert.equal(detail.revisions[0].revision, 0);
  assert.equal((await app.inject({ method: "GET", url: "/api/prompts/no.such-prompt" })).statusCode, 404);

  const render = async (id: string, body: object) => (await app.inject({ method: "POST", url: `/api/prompts/${id}/render`, payload: body })).json();
  assert.equal((await render("planning.decompose", { sample: "truncated-single" })).text, golden("planning.truncated-single"));
  assert.equal((await render("dispatch.task-brief", { sample: "shared-step" })).text, golden("dispatch.task-brief.shared-step"));
  assert.equal((await render("dispatch.task-brief", { sample: "review-reply.reply" })).text, golden("dispatch.task-brief.review-reply.reply"));
  // a draft renders without saving; its problems come back with it
  const draft = await render("planning.package-objective", { body: "{{objective}} ({{request}}) {{requets}}", sample: "proposed" });
  assert.match(draft.text, /^Add a token-bucket rate limiter/);
  assert.deepEqual(draft.problems, ['unknown variable "requets"']);
  // params change the preview: a smaller listing limit truncates sooner
  const limited = await render("planning.decompose", { body: (await app.inject({ method: "GET", url: "/api/prompts/planning.decompose" })).json().revisions[0].body, params: { pathLimitSingle: 2, pathLimitMulti: 2 }, sample: "single" });
  assert.match(limited.text, /Repository files \(5, first 2 shown\):\n- package\.json\n- README\.md\n\n/);
  assert.equal((await app.inject({ method: "POST", url: "/api/prompts/dispatch.task-brief/render", payload: { sample: "nope" } })).statusCode, 400);
  await app.close();
});

test("saves are validated: missing locked partials, unknown variables, oversize output, bad params and parse errors are refused", async () => {
  const { studio, app } = await studioApp("prompt-api-validate");
  const seed = studio.prompts.resolve("planning.decompose");
  const save = (id: string, payload: object) => app.inject({ method: "POST", url: `/api/prompts/${id}/revisions`, payload: { note: "try", ...payload } });
  const refused = async (id: string, payload: object, pattern: RegExp) => {
    const r = await save(id, payload);
    assert.equal(r.statusCode, 400, r.body);
    assert.ok(r.json().problems.some((p: string) => pattern.test(p)), `${pattern} in ${r.json().problems}`);
  };
  await refused("planning.decompose", { body: seed.body.replace("{{> planning.output-contract}}", "") }, /must include the locked partial \{\{> planning\.output-contract\}\}/);
  await refused("planning.decompose", { body: seed.body.replace("Request: {{objective}}", "Request: {{objectve}}") }, /unknown variable "objectve"/);
  await refused("planning.decompose", { body: seed.body + "\n{{> planning.secret}}" }, /unknown partial "planning\.secret"/);
  const flood = "{{#repositories}}{{#paths}}- {{.}} is a file in the repository under review\n{{/paths}}{{/repositories}}".repeat(12);
  await refused("planning.decompose", { body: seed.body + "\n" + flood }, /sample "truncated-single" renders to more than 64 KiB/);
  await refused("planning.decompose", { body: seed.body, params: { pathLimitSingle: 5000, pathLimitMulti: 150 } }, /pathLimitSingle must be a whole number from 1 to 1000/);
  await refused("planning.decompose", { body: seed.body, params: { pathLimitSingle: 300, pathLimitMulti: 150, maxPackages: 20 } }, /unknown param maxPackages/);
  await refused("dispatch.task-brief", { body: "{{#publish}}unclosed\n{{> brief.scope}}\n{{> brief.deliverable}}\n{{> brief.rules}}" }, /does not parse/);
  await refused("dispatch.launch-wrapper", { body: "{{brief}}", note: " " }, /a note saying what changed is required/);
  await refused("dispatch.launch-wrapper", { body: "{{brief}}", basedOn: 7 }, /basedOn must be an existing revision/);
  assert.equal(studio.prompts.revisions("planning.decompose").length, 1, "nothing was saved");
  await app.close();
});

test("only people change prompts: agents and runners are refused, and with access control reading needs an account", async () => {
  const { studio, app } = await studioApp("prompt-api-identity");
  const body = { body: "{{brief}}\n\nSee .devstudio/TASK.md.", note: "shorter pointer" };
  // the loopback edition without accounts: a caller that says it is an agent is refused
  const agent = await app.inject({ method: "POST", url: "/api/prompts/dispatch.launch-wrapper/revisions", payload: { ...body, actor: { type: "agent", identity: "EXEC-1" } } });
  assert.equal(agent.statusCode, 403);
  assert.match(agent.json().error, /changed by people/);
  assert.equal((await app.inject({ method: "POST", url: "/api/prompts/dispatch.launch-wrapper/activate", payload: { revision: 0, actor: { type: "system", identity: "x" } } })).statusCode, 403);
  await app.close();

  const token = (who: string) => `synthetic_token_for_prompt_tests_only_${who}_0123456789`;
  const roles = ["viewer", "operator", "approver"] as const;
  const secured = Fastify();
  installAccess(secured, parseCredentials([...roles.map(role => ({ id: role, role, token: token(role) })),
    { id: "runner-1", role: "runner", runnerId: "runner-1", token: token("runner") }]));
  await registerRoutes(secured, studio);
  const as = (who: string) => ({ authorization: `Bearer ${token(who)}` });
  const call = (method: "GET" | "POST" | "PUT", url: string, who?: string, payload?: object) =>
    secured.inject({ method, url, headers: who ? as(who) : {}, payload });
  assert.equal((await call("GET", "/api/prompts")).statusCode, 401, "reading needs an account");
  assert.equal((await call("POST", "/api/prompts/dispatch.task-brief/render", undefined, { sample: "feature" })).statusCode, 401, "rendering needs an account");
  assert.equal((await call("GET", "/api/prompts", "runner")).statusCode, 403, "a runner may not read prompts");
  assert.equal((await call("POST", "/api/prompts/dispatch.launch-wrapper/revisions", "runner", body)).statusCode, 403, "a runner may not change prompts");
  assert.equal((await call("GET", "/api/prompts/dispatch.task-brief", "viewer")).statusCode, 200);
  assert.equal((await call("POST", "/api/prompts/dispatch.task-brief/render", "viewer", { sample: "feature" })).statusCode, 200);
  assert.equal((await call("POST", "/api/prompts/dispatch.launch-wrapper/revisions", "viewer", body)).statusCode, 403);
  assert.equal((await call("POST", "/api/prompts/dispatch.launch-wrapper/revisions", "operator", body)).statusCode, 403);
  const saved = await call("POST", "/api/prompts/dispatch.launch-wrapper/revisions", "approver", { ...body, actor: { type: "agent", identity: "spoof" } });
  assert.equal(saved.statusCode, 201, saved.body);
  assert.equal(saved.json().author, "approver", "the authenticated identity is the author, whatever the body claims");
  assert.equal((await call("PUT", "/api/prompts/dispatch.launch-wrapper/variants/short", "operator", { revision: 1 })).statusCode, 403);
  assert.equal((await call("PUT", "/api/prompts/dispatch.launch-wrapper/variants/short", "approver", { revision: 1 })).statusCode, 200);
  assert.equal((await call("POST", "/api/prompts/dispatch.launch-wrapper/activate", "approver", { revision: 1 })).statusCode, 200);
  const audit = (await call("GET", "/api/prompts/dispatch.launch-wrapper", "viewer")).json().audit;
  assert.deepEqual(audit.map((a: any) => [a.action, a.revision, a.actor]), [["save", 1, "approver"], ["variant", 1, "approver"], ["activate", 1, "approver"]]);
  await secured.close();
});

test("save → activate → a fresh dispatch uses it → revert to the seed", { timeout: 120_000 }, async () => {
  const { studio, app } = await studioApp("prompt-api-lifecycle");
  const seed = (await app.inject({ method: "GET", url: "/api/prompts/dispatch.task-brief" })).json().seed;
  const body = seed.body.replace("## Objective\n{{objective}}", "## Objective\n{{objective}}\nKeep the change small and explain it in the commit message.");
  const saved = await app.inject({ method: "POST", url: "/api/prompts/dispatch.task-brief/revisions", payload: { body, note: "ask for small changes", basedOn: 0 } });
  assert.equal(saved.statusCode, 201, saved.body);
  assert.equal(saved.json().revision, 1);
  assert.equal(studio.prompts.activeRevision("dispatch.task-brief"), 0, "saving does not activate");
  assert.equal((await app.inject({ method: "PUT", url: "/api/prompts/dispatch.task-brief/variants/small", payload: { revision: 1 } })).json().variants.small, 1);
  assert.equal((await app.inject({ method: "PUT", url: "/api/prompts/dispatch.task-brief/variants/Bad Name", payload: { revision: 1 } })).statusCode, 400);
  const activated = await app.inject({ method: "POST", url: "/api/prompts/dispatch.task-brief/activate", payload: { revision: 1 } });
  assert.equal(activated.json().active, 1);
  assert.equal((await app.inject({ method: "GET", url: "/api/prompts" })).json().find((p: any) => p.id === "dispatch.task-brief").modified, true);

  const { ex: first, task: firstTask } = await dispatchBootstrap(studio, "lifecycle-one");
  assert.match(firstTask, /Keep the change small and explain it in the commit message\./);
  assert.deepEqual(first.promptRefs![0], { id: "dispatch.task-brief", revision: 1, digest: saved.json().digest });
  assert.equal(studio.artifacts.getJson<ExecutionEvidence>(first.evidenceRef!)!.brief!.promptRefs[0].revision, 1);
  // the saved revision rendered against the stored execution reproduces its TASK.md
  const rerender = (await app.inject({ method: "POST", url: "/api/prompts/dispatch.task-brief/render", payload: { variant: "small", executionId: first.executionId } })).json();
  assert.equal(rerender.text, firstTask);
  assert.equal(rerender.promptRef.revision, 1);

  const reverted = await app.inject({ method: "POST", url: "/api/prompts/dispatch.task-brief/activate", payload: { revision: 0 } });
  assert.equal(reverted.json().active, 0);
  const { ex: second, task: secondTask } = await dispatchBootstrap(studio, "lifecycle-two");
  assert.doesNotMatch(secondTask, /Keep the change small/);
  assert.equal(second.promptRefs![0].revision, 0);
  assert.equal(studio.prompts.revisions("dispatch.task-brief").length, 2, "reverting keeps the history");
  const usage = (await app.inject({ method: "GET", url: "/api/prompts/dispatch.task-brief/usage" })).json().usage;
  assert.deepEqual(usage, { 0: { plans: [], executions: [second.executionId] }, 1: { plans: [], executions: [first.executionId] } });
  const audit = (await app.inject({ method: "GET", url: "/api/prompts/dispatch.task-brief" })).json().audit.map((a: any) => a.action);
  assert.deepEqual(audit, ["save", "variant", "activate", "revert"]);
  assert.deepEqual(studio.ledger.query({ type: "prompt." }).map(e => e.eventType), ["prompt.revision.saved", "prompt.variant.named", "prompt.activated", "prompt.activated"]);
  await app.close();
});

test("an active revision based on an older seed is flagged stale", () => {
  const file = join(mkdtempSync(join(tmpdir(), "prompts-")), "prompts.json");
  const store = new PromptStore(file);
  const human = { type: "human" as const, identity: "t" };
  store.activate("dispatch.launch-wrapper", store.save("dispatch.launch-wrapper", { body: "{{brief}}", note: "no pointer" }, human).revision, human);
  assert.equal(store.list().find(p => p.id === "dispatch.launch-wrapper")!.stale, false);
  const state = JSON.parse(readFileSync(file, "utf8"));
  state.revisions["dispatch.launch-wrapper"][0].seedVersion = "0.9.0";
  writeFileSync(file, JSON.stringify(state));
  assert.equal(store.list().find(p => p.id === "dispatch.launch-wrapper")!.stale, true);
  assert.equal(store.detail("dispatch.launch-wrapper").stale, true);
});

test("DEVSTUDIO_PROMPTS_DIR replaces seed templates file by file", () => {
  const dir = mkdtempSync(join(tmpdir(), "prompt-override-"));
  writeFileSync(join(dir, "dispatch.launch-wrapper.md"), readFileSync(resolve(ROOT, "registries/prompts/dispatch.launch-wrapper.md"), "utf8")
    .replace("The full task brief is also available", "The brief is also at"));
  const seeds = new PromptRegistry(), overridden = new PromptRegistry(undefined, dir);
  assert.match(overridden.prompt("dispatch.launch-wrapper").body, /The brief is also at/);
  assert.equal(overridden.prompt("dispatch.launch-wrapper").source, join(dir, "dispatch.launch-wrapper.md"));
  assert.notEqual(overridden.resolve("dispatch.launch-wrapper").digest, seeds.resolve("dispatch.launch-wrapper").digest);
  assert.equal(overridden.resolve("dispatch.task-brief").digest, seeds.resolve("dispatch.task-brief").digest, "other seeds are untouched");
  writeFileSync(join(dir, "dispatch.extra.md"), "---\nid: dispatch.extra\n---\n");
  assert.throws(() => new PromptRegistry(undefined, dir), /does not replace a seed template/);
  const copy = mkdtempSync(join(tmpdir(), "prompt-override-"));
  cpSync(resolve(ROOT, "registries/prompts/partials"), join(copy, "partials"), { recursive: true });
  assert.doesNotThrow(() => new PromptRegistry(undefined, copy), "partials in the override directory are ignored: they are code-owned");
  assert.throws(() => new PromptRegistry(undefined, join(dir, "missing")), /does not exist/);
});

test("line diff marks kept, removed and added lines", () => {
  assert.deepEqual(lineDiff("a\nb\nc", "a\nB\nc\nd").map(d => d.op + d.line), [" a", "-b", "+B", " c", "+d"]);
  assert.deepEqual(lineDiff("same", "same"), [{ op: " ", line: "same" }]);
});

test("CLI: prompts list, show, render and diff", { timeout: 60_000 }, async () => {
  const { studio, app } = await studioApp("prompt-api-cli");
  const human = { type: "human" as const, identity: "t" };
  const body = studio.prompts.resolve("dispatch.launch-wrapper").body.replace("also available at", "kept at");
  studio.prompts.activate("dispatch.launch-wrapper", studio.prompts.save("dispatch.launch-wrapper", { body, note: "shorter" }, human).revision, human);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath, ["--import", "tsx", "apps/control-plane/src/cli.ts", ...args],
    { cwd: ROOT, env: { ...process.env, DEVSTUDIO_API: address + "/api" } })).stdout;
  try {
    const list = JSON.parse(await cli("prompts", "list", "--json"));
    assert.deepEqual(list.find((p: any) => p.id === "dispatch.launch-wrapper"), { id: "dispatch.launch-wrapper", used: "Harness", active: 1, revisions: 2, state: "modified", variants: "" });
    assert.match(await cli("prompts", "show", "dispatch.launch-wrapper"), /revision 1 \(active\) — shorter[\s\S]*The full task brief is kept at \.devstudio\/TASK\.md\./);
    assert.equal(await cli("prompts", "render", "planning.decompose", "--sample", "multi"), golden("planning.multi") + "\n");
    const draft = join(mkdtempSync(join(tmpdir(), "draft-")), "draft.md");
    writeFileSync(draft, "{{objective}} — part of: {{request}}\n");
    assert.equal(await cli("prompts", "render", "planning.package-objective", "--file", draft),
      "Add a token-bucket rate limiter in src/limit.js. — part of: Add a retry helper, a rate limiter and request logging to the HTTP client.\n");
    assert.equal(await cli("prompts", "diff", "dispatch.launch-wrapper"),
      "--- dispatch.launch-wrapper revision 0\n+++ dispatch.launch-wrapper revision 1\n {{brief}}\n \n-The full task brief is also available at .devstudio/TASK.md.\n+The full task brief is kept at .devstudio/TASK.md.\n");
  } finally { await app.close(); }
});
