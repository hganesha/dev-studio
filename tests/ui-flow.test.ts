import { DATA } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { build } from "vite";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";

/**
 * Browser smoke test for the workflow spine: describe a task, approve the plan, let the work run, review, deliver.
 * Uses the conformance "demo" workflow with the fixture harness, so it needs no network and no credentials.
 * Skips (rather than fails) when Playwright or Chromium is not available on the machine.
 */
const root = resolve(import.meta.dirname, "..");

function loadPlaywright(): any {
  const require = createRequire(import.meta.url);
  for (const find of [() => require("playwright"), () => require(join(execFileSync("npm", ["root", "-g"]).toString().trim(), "playwright"))]) {
    try { return find(); } catch { /* try the next location */ }
  }
  return undefined;
}

const WIDTHS = [1024, 1280, 1440];
const THEMES = ["dark", "light"] as const;

test("create a task, approve, run, review and deliver it in the browser", { timeout: 150_000 }, async t => {
  const playwright = loadPlaywright();
  if (!playwright) return t.skip("Playwright is not installed here");
  let browser: any;
  try { browser = await playwright.chromium.launch(); }
  catch (e: any) { return t.skip(`Chromium could not start here: ${String(e.message).split("\n")[0]}`); }
  const shots = process.env.DEVSTUDIO_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  const out = mkdtempSync(join(tmpdir(), "devstudio-web-"));
  t.after(async () => { await browser.close(); rmSync(out, { recursive: true, force: true }); });

  await build({ configFile: join(root, "apps/studio-web/vite.config.ts"), logLevel: "silent", build: { outDir: out, emptyOutDir: true } });
  const studio = await createPlatform({ dataDir: DATA });
  const app = Fastify({ forceCloseConnections: true });
  await registerRoutes(app, studio);
  await app.register(fastifyStatic, { root: out, prefix: "/" });
  app.setNotFoundHandler((req, reply) => req.url.startsWith("/api") ? reply.code(404).send({ error: "not found" }) : reply.sendFile("index.html"));
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "dark" });
  const page = await context.newPage();
  const problems: string[] = [];
  page.on("pageerror", (e: Error) => problems.push(e.message));
  const shot = async (name: string) => {
    if (!shots) return;
    for (const theme of THEMES) {
      await page.evaluate((th: string) => { document.documentElement.dataset.theme = th; }, theme);
      await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
    }
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  };
  const see = (locator: any, timeout = 15_000) => locator.waitFor({ state: "visible", timeout });
  const button = (name: string | RegExp) => page.getByRole("button", { name });

  await t.test("the front door starts with one prompt and a repository", async () => {
    await page.goto(base);
    await see(page.getByRole("heading", { name: "Work", exact: true }));
    await see(page.getByText("Nothing needs you."));
    await shot("01-launchpad-empty");
    await page.getByText("Developer", { exact: true }).click();
    await button("Load conformance fixtures").click();
    const repo = page.getByRole("checkbox", { name: /node-service/ });
    await see(repo);
    await repo.check();
    await page.getByRole("textbox", { name: "What should change?" }).fill("Add farewell and emphasis helpers to the greeting service.");
    await page.getByText("Advanced options").click();
    await page.getByLabel("Kind of work").selectOption("demo");
    await shot("02-launchpad-filled");
    await button("Make a plan").click();
  });

  await t.test("the plan waits for approval, then approving starts the work", async () => {
    await see(button("Approve and start"));
    await see(page.getByText("Nothing runs until you approve."));
    await see(page.getByText("Farewell helper", { exact: false }).first());
    await shot("03-plan");
    await button("Approve and start").click();
    await see(page.locator('nav[aria-label="Progress"] button[aria-current="step"]', { hasText: "Run" }));
    // what the agent is doing is told in plain sentences, with the step named by its title
    await see(page.getByText("Agent started working").first());
    await see(page.getByText(/^WP-0\d (Farewell|Emphasis) helper/).first());
    await shot("04-running");
  });

  await t.test("finished work is reviewed and delivered until the task is done", async () => {
    const deliver = button("Deliver changes");
    const done = page.getByText("Delivered.", { exact: true });
    let reviewed = false;
    for (let round = 0; round < 6; round++) {
      await Promise.race([deliver.waitFor({ state: "visible", timeout: 60_000 }), done.waitFor({ state: "visible", timeout: 60_000 })]);
      if (await done.isVisible()) break;
      if (!reviewed) {
        // the Review tab shows what changed and the checks behind it, using plain step names
        await see(page.getByText("Farewell helper").first());
        await see(page.getByText("All checks passed").first());
        reviewed = true;
        await shot("05-review");
      }
      await deliver.click();
      await deliver.waitFor({ state: "hidden", timeout: 15_000 });
    }
    await see(done);
    assert.ok(reviewed, "the review stage was shown at least once");
    await see(page.getByText("3 of 3 steps done"));
    await shot("06-done");
    assert.equal(await deliver.count(), 0, "no primary action is left once the task is delivered");
    await see(page.getByRole("heading", { name: "Delivered", exact: true }));
  });

  await t.test("the work list shows the task as delivered and nothing needs attention", async () => {
    await page.getByRole("link", { name: "Work" }).click();
    const row = page.getByRole("link", { name: /Add farewell and emphasis helpers/ });
    await see(row);
    assert.match(await row.innerText(), /Delivered/);
    await see(page.getByText("Nothing needs you."));
    await shot("07-work-list");
  });

  const [ini] = await (await fetch(`${base}/api/initiatives`)).json() as any[];
  await t.test("old page routes lead to the right place", async () => {
    const at = async (hash: string, expected: RegExp) => {
      await page.goto(`${base}/#/${hash}`);
      await page.waitForFunction((re: string) => new RegExp(re).test(location.hash), expected.source, { timeout: 10_000 });
    };
    await at(`planning?plan=${ini.planId}`, new RegExp(`#/work/${ini.id}/plan`));
    await at("cockpit", new RegExp(`#/work/${ini.id}/run`));
    await at("integration", new RegExp(`#/work/${ini.id}/deliver`));
    await at("registry?tab=scanners", /#\/settings\/registry\?tab=scanners/);
    await at("governance", /#\/settings\/governance/);
    await see(page.getByRole("heading", { name: "Settings", exact: true }));
    await shot("08-settings");
    await at("launchpad", /#\/work$/);
    await see(page.getByRole("heading", { name: "Work", exact: true }));
  });

  // a second task left at the plan stage, so the primary button is on screen for the layout checks
  const second = await (await fetch(`${base}/api/initiatives`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Second task with a rather long title to make sure it wraps instead of overflowing", objective: "Another change", repositoryIds: ini.repositoryIds, workflow: "demo", checks: {} }) })).json() as any;
  await fetch(`${base}/api/initiatives/${second.id}/plan`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });

  await t.test("pages fit at common widths in both themes with the primary action fully visible", async () => {
    const pages = [["work", "Make a plan"], [`work/${second.id}`, "Approve and start"], [`work/${ini.id}/review`, ""], [`work/${ini.id}/run`, ""], ["settings", ""]] as const;
    for (const theme of THEMES) for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      for (const [hash, primary] of pages) {
        await page.goto(`${base}/#/${hash}`);
        await page.evaluate((th: string) => { document.documentElement.dataset.theme = th; }, theme);
        if (primary) await see(button(primary));
        else await see(page.getByRole("navigation").first());
        await page.waitForLoadState("networkidle");
        const m = await page.evaluate(() => {
          const main = document.querySelector(".main") as HTMLElement;
          const clipped = [...document.querySelectorAll<HTMLElement>(".btn.primary")].filter(b => b.offsetParent).filter(b => {
            const r = b.getBoundingClientRect();
            return b.scrollWidth > b.clientWidth + 1 || r.left < 0 || r.right > window.innerWidth;
          }).map(b => b.textContent);
          return { page: document.documentElement.scrollWidth - window.innerWidth, main: main.scrollWidth - main.clientWidth, clipped };
        });
        const where = `${hash} at ${width}px (${theme})`;
        assert.ok(m.page <= 0, `page overflows horizontally: ${where}`);
        assert.ok(m.main <= 0, `content overflows horizontally: ${where}`);
        assert.deepEqual(m.clipped, [], `primary button clipped: ${where}`);
        
      }
    }
  });

  assert.deepEqual(problems, [], "the browser reported no script errors");
});
