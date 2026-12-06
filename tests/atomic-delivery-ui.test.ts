import { DATA } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { build } from "vite";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { packageKey } from "../packages/persistence/store.ts";

/**
 * The Deliver tab for a delivery to several repositories: one sentence, one chip per repository, and a plain
 * "Nothing was delivered" box on failure. State is seeded directly (no agent runs), so this is quick.
 * Skips when Playwright or Chromium is not available.
 */
const root = resolve(import.meta.dirname, "..");
function loadPlaywright(): any {
  const require = createRequire(import.meta.url);
  for (const find of [() => require("playwright"), () => require(join(execFileSync("npm", ["root", "-g"]).toString().trim(), "playwright"))]) {
    try { return find(); } catch { /* try the next location */ }
  }
  return undefined;
}
function makeRepo(name: string) {
  const dir = join(DATA, "ui-src", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, scripts: { test: "node --test" } }));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]);
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "init");
  return dir;
}

test("the Deliver tab shows a group of repositories, what failed, and that nothing was delivered", { timeout: 120_000 }, async t => {
  const playwright = loadPlaywright();
  if (!playwright) return t.skip("Playwright is not installed here");
  let browser: any;
  try { browser = await playwright.chromium.launch(); }
  catch (e: any) { return t.skip(`Chromium could not start here: ${String(e.message).split("\n")[0]}`); }
  const out = mkdtempSync(join(tmpdir(), "devstudio-web-"));
  t.after(async () => { await browser.close(); rmSync(out, { recursive: true, force: true }); });
  await build({ configFile: join(root, "apps/studio-web/vite.config.ts"), logLevel: "silent", build: { outDir: out, emptyOutDir: true } });

  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const api = await studio.registerRepository(makeRepo("api"), "api", {});
  const web = await studio.registerRepository(makeRepo("web"), "web", {});
  await studio.inspectRepository(api.id); await studio.inspectRepository(web.id);
  const ini = await studio.createInitiative("Show service health", "Add health to api and status to web", [api.id, web.id], "feature");
  const plan = await studio.planInitiative(ini.id);
  studio.approvePlan(plan.id);
  const at = new Date().toISOString();
  studio.store.mutate(s => {
    for (const w of plan.packages) s.packageStates[packageKey(plan.id, w.metadata.id)].state = "IntegrationQueued";
    const batch = (id: string, repositoryId: string, state: any, detail: string) =>
      s.batches[id] = { id, initiativeId: ini.id, changeSetIds: [], state, repositoryId, groupId: "GROUP-1", createdAt: at,
        steps: [{ step: "collect", ok: true, detail: "CS-1", at }, ...(state === "failed" ? [{ step: "validate" as const, ok: false, detail: detail, at }] : [])] };
    batch("BATCH-API", api.id, "validated", "");
    batch("BATCH-WEB", web.id, "failed", "WP-02: exit 1");
    s.deliveryGroups["GROUP-1"] = { id: "GROUP-1", initiativeId: ini.id, batchIds: ["BATCH-API", "BATCH-WEB"], state: "failed", createdAt: at, updatedAt: at,
      detail: "web: the final check on the combined changes did not pass (WP-02: exit 1)." };
  });

  const app = Fastify({ forceCloseConnections: true });
  await registerRoutes(app, studio);
  await app.register(fastifyStatic, { root: out, prefix: "/" });
  app.setNotFoundHandler((req, reply) => req.url.startsWith("/api") ? reply.code(404).send({ error: "not found" }) : reply.sendFile("index.html"));
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "dark" })).newPage();
  const problems: string[] = [];
  page.on("pageerror", (e: Error) => problems.push(e.message));
  const see = (locator: any) => locator.waitFor({ state: "visible", timeout: 15_000 });
  const setGroup = (state: string, detail: string) => studio.store.mutate(s => { Object.assign(s.deliveryGroups["GROUP-1"], { state, detail, updatedAt: new Date().toISOString() }); });

  await t.test("a group that did not go through says nothing was delivered, and why", async () => {
    await page.goto(`${base}/#/work/${ini.id}/deliver`);
    await see(page.locator(".verdict", { hasText: "did not go through." }));
    const box = page.getByRole("alert");
    await see(box);
    assert.match(await box.innerText(), /^Nothing was delivered\. web: the final check on the combined changes did not pass/);
    await see(page.locator(".chip", { hasText: "api" }).getByText("Checked"));
    await see(page.locator(".chip", { hasText: "web" }).getByText("Did not finish"));
    await see(page.getByRole("button", { name: "Try delivering again" }));
    await see(page.getByText("Needs your attention"));
    assert.equal(await page.getByText("BATCH-API").isVisible(), false, "IDs stay out of the default view");
  });

  await t.test("a rolled-back and a partly undone group are described honestly", async () => {
    setGroup("rolled-back", "web could not be delivered: could not create draft pull request (HTTP 503). What had already been delivered was undone.");
    studio.store.mutate(s => { s.batches["BATCH-API"].state = "rolled-back"; });
    await see(page.locator(".verdict", { hasText: "did not go through and was undone." }));
    await see(page.locator(".chip", { hasText: "api" }).getByText("Undone"));
    assert.match(await page.getByRole("alert").innerText(), /^Nothing was delivered\. web could not be delivered/);
    setGroup("partial", "web could not be delivered: HTTP 503. Some of it could not be undone and needs cleaning up by hand: api: the branch devstudio/delivery/init-x still has the delivered commit (locked).");
    await see(page.locator(".verdict", { hasText: "only partly went through." }));
    assert.match(await page.getByRole("alert").innerText(), /^Part of this delivery is still in place\. .*api: the branch/);
  });

  await t.test("while delivering, it says so and shows no failure box", async () => {
    setGroup("publishing", "Delivering to 2 repositories together.");
    studio.store.mutate(s => { s.batches["BATCH-API"].state = "published"; s.batches["BATCH-WEB"].state = "validated"; });
    await see(page.getByText("Delivering to 2 repositories together.").first());
    // the text can match an element already on screen, so wait for the page to drop the previous state's alert
    await page.getByRole("alert").first().waitFor({ state: "detached", timeout: 15_000 });
    assert.equal(await page.getByRole("alert").count(), 0);
  });

  await t.test("every repository delivered but the group still opening pull requests: never 'Delivered' yet", async () => {
    studio.store.mutate(s => {
      s.batches["BATCH-WEB"].state = "published";
      for (const w of plan.packages) s.packageStates[packageKey(plan.id, w.metadata.id)].state = "Delivered";
      s.initiatives[ini.id].status = "delivered";
    });
    await page.goto(`${base}/#/work/${ini.id}/deliver`);
    await see(page.locator(".verdict", { hasText: "Delivering to 2 repositories together." }));
    await see(page.locator(".now-line", { hasText: "Delivering to 2 repositories together." }));
    assert.equal(await page.getByText("Delivered.", { exact: true }).count(), 0, "the group can still be undone");
    setGroup("published", "Delivered to 2 repositories together.");
    await see(page.locator(".verdict", { hasText: "Delivered to 2 repositories together." }));
    await see(page.getByText("Delivered.", { exact: true }));
    // put the failed state back for the layout checks below
    studio.store.mutate(s => {
      s.batches["BATCH-API"].state = "validated"; s.batches["BATCH-WEB"].state = "failed";
      for (const w of plan.packages) s.packageStates[packageKey(plan.id, w.metadata.id)].state = "IntegrationQueued";
      s.initiatives[ini.id].status = "approved";
    });
  });

  await t.test("it fits in both themes at common widths", async () => {
    setGroup("rolled-back", "web could not be delivered: could not create draft pull request (HTTP 503) with a rather long explanation that must wrap instead of overflowing the page. What had already been delivered was undone.");
    for (const theme of ["dark", "light"]) for (const width of [1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${base}/#/work/${ini.id}/deliver`);
      await page.evaluate((th: string) => { document.documentElement.dataset.theme = th; }, theme);
      await see(page.getByRole("alert")).catch(async (e: Error) => { throw new Error(`${e.message}\n${(await page.locator("main, .page").first().innerText()).slice(0, 800)}`); });
      const over = await page.evaluate(() => ({ page: document.documentElement.scrollWidth - window.innerWidth,
        main: ((document.querySelector(".main") as HTMLElement).scrollWidth - (document.querySelector(".main") as HTMLElement).clientWidth) }));
      assert.ok(over.page <= 0 && over.main <= 0, `overflow at ${width}px (${theme})`);
      if (process.env.DEVSTUDIO_SHOTS) { mkdirSync(process.env.DEVSTUDIO_SHOTS, { recursive: true }); await page.screenshot({ path: join(process.env.DEVSTUDIO_SHOTS, `deliver-group-${width}-${theme}.png`) }); }
    }
  });
  assert.deepEqual(problems, []);
});
