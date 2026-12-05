import { DATA } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Fastify from "fastify";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { renderTaskBrief } from "../adapters/harness-common/base.ts";
import { compileContext } from "../packages/context-compiler/compile.ts";
import { isLaterVersion, verifyAcceptance } from "../packages/verification-engine/verify.ts";

let counter = 0;
function makeRepo(name: string, files: Record<string, string>) {
  const dir = join(DATA, `ps-${++counter}`, name);
  for (const [file, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), content); }
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]);
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "init");
  return dir;
}
const lib = JSON.stringify({ name: "api", version: "1.2.3", type: "module", scripts: { test: "node --test" } });

async function setup(files: Record<string, string>, checks?: object) {
  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const repo = await studio.registerRepository(makeRepo("api", files), "api", {});
  await studio.inspectRepository(repo.id);
  const ini = await studio.createInitiative("Release", "Add a health function", [repo.id], "feature", checks);
  const plan = await studio.planInitiative(ini.id);
  const app = Fastify(); await registerRoutes(app, studio);
  const url = `/api/plans/${plan.id}/packages/${plan.packages[0].metadata.id}/publishing`;
  return { studio, plan, app, url, wp: plan.packages[0] };
}

test("a step can be set to publish its package before approval, with what will be published shown back", async () => {
  delete process.env.DEVSTUDIO_NPM_TOKEN;
  const t = await setup({ "package.json": lib, "src/index.js": "export const v = 1;\n" });
  const before = (await t.app.inject({ method: "GET", url: t.url })).json<any>();
  assert.deepEqual([before.eligible, before.editable, before.publish, before.package, before.tokenSet], [true, true, null, { name: "api", version: "1.2.3" }, false]);

  const bad = await t.app.inject({ method: "PUT", url: t.url, payload: { registry: "not a url" } });
  assert.equal(bad.statusCode >= 400, true); assert.match(bad.body, /must be a URL/);
  const plain = await t.app.inject({ method: "PUT", url: t.url, payload: { registry: "http://registry.example.com" } });
  assert.match(plain.body, /must use https/);
  const named = await t.app.inject({ method: "PUT", url: t.url, payload: { registry: "https://registry.example.com/", tokenEnv: "lowercase token" } });
  assert.match(named.body, /environment variable name/);

  t.wp.spec.scope.writable = ["src/**"];
  const saved = await t.app.inject({ method: "PUT", url: t.url, payload: { registry: "https://registry.example.com/", tokenEnv: "ACME_NPM_TOKEN", tag: "next" } });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(t.wp.spec.publish, { registry: "https://registry.example.com", tokenEnv: "ACME_NPM_TOKEN", tag: "next" });
  assert.ok(t.wp.spec.scope.writable.includes("package.json"), "the step may change package.json, because it has to raise the version");
  const after = saved.json<any>();
  assert.deepEqual([after.tokenEnv, after.tokenSet], ["ACME_NPM_TOKEN", false], "only whether the credential exists is reported, never its value");
  process.env.ACME_NPM_TOKEN = "fixture_value_that_must_not_be_echoed";
  const withToken = await t.app.inject({ method: "GET", url: t.url });
  assert.equal(withToken.json<any>().tokenSet, true);
  assert.equal(withToken.body.includes("fixture_value_that_must_not_be_echoed"), false);
  delete process.env.ACME_NPM_TOKEN;

  const cleared = await t.app.inject({ method: "DELETE", url: t.url });
  assert.equal(cleared.json<any>().publish, null);
  assert.equal(t.wp.spec.publish, undefined);
});

test("the agent is told to raise the version and not to publish anything itself", async () => {
  const t = await setup({ "package.json": lib, "src/index.js": "export const v = 1;\n" });
  await t.app.inject({ method: "PUT", url: t.url, payload: { registry: "https://registry.example.com/" } });
  const brief = renderTaskBrief({ workPackage: t.wp, repositorySnapshot: "x", architectureRefs: [], contractRefs: [], decisionRefs: [], dependencyArtifactRefs: [], codingStandards: [], acceptanceCriteria: [], allowedCapabilities: [], executionPolicyRef: "x" } as any);
  assert.match(brief, /## Publishing/);
  assert.match(brief, /registry\.example\.com/);
  assert.match(brief, /raise it/);
  assert.match(brief, /Do not publish anything yourself/);
  void compileContext;
});

test("publishing cannot be changed once the plan is approved, and is not offered where there is no package", async () => {
  const t = await setup({ "package.json": lib, "src/index.js": "export const v = 1;\n" });
  t.studio.approvePlan(t.plan.id);
  const late = await t.app.inject({ method: "PUT", url: t.url, payload: { registry: "https://registry.example.com/" } });
  assert.match(late.body, /before the plan is approved/);
  assert.equal((await t.app.inject({ method: "GET", url: t.url })).json<any>().editable, false);

  const none = await setup({ "src/main.py": "print(1)\n" }, { test: "true" });
  const info = (await none.app.inject({ method: "GET", url: none.url })).json<any>();
  assert.deepEqual([info.eligible, info.package], [false, null]);
  assert.match((await none.app.inject({ method: "PUT", url: none.url, payload: { registry: "https://registry.example.com/" } })).body, /no package\.json/);

  const priv = await setup({ "package.json": JSON.stringify({ name: "api", version: "1.0.0", private: true }) }, { test: "true" });
  assert.match((await priv.app.inject({ method: "PUT", url: priv.url, payload: { registry: "https://registry.example.com/" } })).body, /private/);
});

test("choosing to publish adds the version check to the step, and choosing not to takes it away", async () => {
  const t = await setup({ "package.json": lib, "src/index.js": "export const v = 1;\n" });
  await t.app.inject({ method: "PUT", url: t.url, payload: { registry: "https://registry.example.com/" } });
  assert.ok(t.wp.spec.acceptance.includes("version_raised"));
  await t.app.inject({ method: "PUT", url: t.url, payload: { registry: "https://registry.example.com/" } });
  assert.equal(t.wp.spec.acceptance.filter((a: string) => a === "version_raised").length, 1, "choosing twice does not add it twice");
  await t.app.inject({ method: "DELETE", url: t.url });
  assert.ok(!t.wp.spec.acceptance.includes("version_raised"));
});

test("which version counts as raised", () => {
  assert.equal(isLaterVersion("1.0.0", "1.0.1"), true);
  assert.equal(isLaterVersion("1.9.9", "2.0.0"), true);
  assert.equal(isLaterVersion("1.2.3", "1.2.3"), false);
  assert.equal(isLaterVersion("1.2.3", "1.2.2"), false);
  assert.equal(isLaterVersion("1.0.0", "1.0.0-beta.1"), false, "a pre-release of the same numbers is not later than the release");
  assert.equal(isLaterVersion("1.0.0-beta.1", "1.0.0"), true);
  assert.equal(isLaterVersion("1.0.0-beta.1", "1.0.0-beta.2"), true);
  assert.equal(isLaterVersion("1.0.0", "next"), false, "not a version");
  assert.equal(isLaterVersion(undefined, "0.1.0"), true);
});

test("the version check reads package.json at the start and at the result, in each package's directory", async () => {
  const dir = makeRepo("shared", { "api/package.json": lib, "web/package.json": JSON.stringify({ name: "web", version: "3.0.0" }) });
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]).toString().trim();
  const baseline = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "api/package.json"), JSON.stringify({ name: "api", version: "1.3.0" }));
  git("commit", "-qam", "bump api");
  const candidate = git("rev-parse", "HEAD");
  const run = async (publish: object) => (await verifyAcceptance({ spec: { acceptance: ["version_raised"], publish } } as any,
    { source: dir, baseline, candidate, diff: "", scope: { passed: true, checks: [] }, artifacts: {} as any, run: async () => ({ code: 0, stdout: "", stderr: "" }) })).result;
  const ok = await run({ registry: "https://r.example.com", dirs: ["api"] });
  assert.deepEqual([ok.passed, ok.checks[0].detail], [true, "api/package.json: 1.2.3 → 1.3.0"]);
  const both = await run({ registry: "https://r.example.com", dirs: ["api", "web"] });
  assert.equal(both.passed, false);
  assert.match(both.checks[0].detail, /web\/package\.json: 3\.0\.0 → 3\.0\.0 \(the version must be raised\)/);
});
