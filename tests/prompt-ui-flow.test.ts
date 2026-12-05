import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { build } from "vite";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import type { ExecutionAttempt, ExecutionEvidence } from "../packages/contracts/index.ts";

/**
 * Phase 4 of docs/prompt-plan.md, in the browser: Settings → Prompts edits the task brief, previews it, saves it with a
 * note and puts it in use; the node-service demo then runs with the fixture harness, and the new wording is in TASK.md, in
 * the evidence, and in the Review tab. Skips (rather than fails) when Playwright or Chromium is not available.
 */
const root = resolve(import.meta.dirname, "..");
const WORDING = "Before you finish, say in one line what you changed.";

function loadPlaywright(): any {
  const require = createRequire(import.meta.url);
  for (const find of [() => require("playwright"), () => require(join(execFileSync("npm", ["root", "-g"]).toString().trim(), "playwright"))]) {
    try { return find(); } catch { /* try the next location */ }
  }
  return undefined;
}

test("edit the task brief in Settings → Prompts, use it, and find it in the next run", { timeout: 150_000 }, async t => {
  const playwright = loadPlaywright();
  if (!playwright) return t.skip("Playwright is not installed here");
  let browser: any;
  try { browser = await playwright.chromium.launch(); }
  catch (e: any) { return t.skip(`Chromium could not start here: ${String(e.message).split("\n")[0]}`); }
  const out = mkdtempSync(join(tmpdir(), "devstudio-web-"));
  t.after(async () => { await browser.close(); rmSync(out, { recursive: true, force: true }); });

  await build({ configFile: join(root, "apps/studio-web/vite.config.ts"), logLevel: "silent", build: { outDir: out, emptyOutDir: true } });
  const studio = await createPlatform({ dataDir: join(DATA, "prompt-ui") });
  const app = Fastify({ forceCloseConnections: true });
  await registerRoutes(app, studio);
  await app.register(fastifyStatic, { root: out, prefix: "/" });
  app.setNotFoundHandler((req, reply) => req.url.startsWith("/api") ? reply.code(404).send({ error: "not found" }) : reply.sendFile("index.html"));
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());

  const page = await (await browser.newContext({ viewport: { width: 1400, height: 1000 } })).newPage();
  const problems: string[] = [];
  page.on("pageerror", (e: Error) => problems.push(e.message));
  const see = (locator: any, timeout = 15_000) => locator.waitFor({ state: "visible", timeout });
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });

  await t.test("the Prompts tab lists every prompt with its state", async () => {
    await page.goto(`${base}/#/settings`);
    await page.getByRole("button", { name: "Prompts", exact: true }).click();
    await see(page.getByText("The wording Studio sends to coding agents"));
    for (const name of ["Planning prompt", "Task brief", "Retry note"]) await see(page.getByRole("button", { name, exact: true }));
    assert.equal(await page.locator(".badge", { hasText: "Default" }).count(), 7);
    await page.getByRole("button", { name: "Task brief", exact: true }).click();
    await see(page.getByRole("textbox", { name: "Template text" }));
  });

  await t.test("editing shows the change in the preview and the changes tab, with locked parts read-only", async () => {
    const editor = page.getByRole("textbox", { name: "Template text" });
    const body: string = await editor.inputValue();
    assert.match(body, /\{\{> brief\.rules\}\}/);
    await see(page.locator(".locked-part summary", { hasText: "brief.rules" }));
    await editor.fill(body.replace("## Objective\n{{objective}}", `## Objective\n{{objective}}\n\n${WORDING}`));
    await see(page.getByLabel("Rendered prompt").filter({ hasText: WORDING }));
    // the named samples are the golden-test cases; a different one renders too
    await page.getByLabel("Render it for").selectOption({ label: "Fix with a regression probe" });
    await see(page.getByLabel("Rendered prompt").filter({ hasText: "Fix empty greeting" }));
    await button("Variables").click();
    await see(page.getByText("{{objective}}", { exact: true }));
    await button("Changes").click();
    await see(page.getByLabel("Changes").locator(".diff-add", { hasText: WORDING }));
  });

  await t.test("saving needs a note and does not put the revision in use; using it is a separate click", async () => {
    const save = button("Save as a new revision");
    assert.equal(await save.isDisabled(), true, "no note, no save");
    await page.getByRole("textbox", { name: "What changed and why" }).fill("Ask for a one-line summary");
    await save.click();
    await see(page.getByText(/Saved as revision 1\. It is not in use yet/));
    assert.equal(studio.prompts.activeRevision("dispatch.task-brief"), 0);
    await button("Use revision 1").click();
    await see(page.getByText("In use:").locator("b", { hasText: "Revision 1" }));
    await see(page.locator(".badge", { hasText: "Modified" }));
    await button("History").click();
    await see(page.getByText("Ask for a one-line summary").first());
    assert.equal(studio.prompts.activeRevision("dispatch.task-brief"), 1);
  });

  let task: { id: string } | undefined;
  await t.test("the node-service demo, run with the fixture harness, gets the new wording in TASK.md and the evidence", async () => {
    const [repo] = await studio.bootstrapFixtures(["node-service"]);
    task = await studio.createInitiative("Greeting demo", "Add farewell and emphasis helpers to the greeting service.", [repo.id], "demo");
    const plan = await studio.planInitiative(task.id);
    studio.approvePlan(plan.id);
    const runs = () => Object.values(studio.store.state.executions).filter(e => e.planId === plan.id);
    const done = (e: ExecutionAttempt) => ["Succeeded", "Failed", "Cancelled"].includes(e.state);
    // steps that wait on others start as their dependencies finish
    await waitFor(() => {
      for (const r of studio.engine.readiness(plan.id).filter(r => r.ready)) void studio.engine.dispatch(plan.id, r.packageId, { harness: "fixture" }).catch(() => undefined);
      return runs().length > 0 && runs().every(done) && runs().some(e => e.state === "Succeeded");
    }, 90_000, 300);
    const ex = runs().find(e => e.state === "Succeeded")!;
    const taskMd = readFileSync(join(studio.dataDir, "workspaces", ex.workspaceId!, ".devstudio", "TASK.md"), "utf8");
    assert.ok(taskMd.includes(WORDING), "TASK.md has the new wording");
    const evidence = studio.artifacts.getJson<ExecutionEvidence>(ex.evidenceRef!)!;
    assert.equal(evidence.brief!.promptRefs.find(r => r.id === "dispatch.task-brief")!.revision, 1);
    assert.ok(studio.artifacts.get(evidence.brief!.ref)!.toString("utf8").includes(WORDING), "the evidence holds the brief with the new wording");
  });

  await t.test("the Review tab shows which brief the agent received, with the wording", async () => {
    await page.goto(`${base}/#/work/${task!.id}/review`);
    await page.locator(".step-change").first().getByText("Execution inputs and provenance").click();
    const brief = page.getByText("Task brief the agent received (brief revision 1)");
    await see(brief);
    await brief.click();
    await see(page.locator("pre.code", { hasText: WORDING }).first());
  });

  await t.test("switching back to the default is one click and keeps the revision", async () => {
    await page.goto(`${base}/#/settings/prompts?id=dispatch.task-brief`);
    await button("Switch back to the default").first().click();
    await see(page.getByText("In use:").locator("b", { hasText: "Default" }));
    assert.equal(studio.prompts.activeRevision("dispatch.task-brief"), 0);
    assert.equal(studio.prompts.revisions("dispatch.task-brief").length, 2);
    assert.deepEqual(problems, [], "no errors in the page");
  });
});
