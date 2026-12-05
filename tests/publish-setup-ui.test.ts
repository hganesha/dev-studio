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

/** The step drawer's "Publish as a package" section. Seeded, no agent runs. Skips when Playwright or Chromium is not available. */
const root = resolve(import.meta.dirname, "..");
function loadPlaywright(): any {
  const require = createRequire(import.meta.url);
  for (const find of [() => require("playwright"), () => require(join(execFileSync("npm", ["root", "-g"]).toString().trim(), "playwright"))]) {
    try { return find(); } catch { /* try the next location */ }
  }
  return undefined;
}
function makeRepo(name = "api", manifest: object = { name: "@acme/api", version: "2.4.0", scripts: { test: "node --test" } }) {
  const dir = join(DATA, "ui-publish", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]);
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "init");
  return dir;
}

test("publishing is chosen in the step drawer, explained in plain words, and locked once the plan is approved", { timeout: 120_000 }, async t => {
  const playwright = loadPlaywright();
  if (!playwright) return t.skip("Playwright is not installed here");
  let browser: any;
  try { browser = await playwright.chromium.launch(); }
  catch (e: any) { return t.skip(`Chromium could not start here: ${String(e.message).split("\n")[0]}`); }
  const out = mkdtempSync(join(tmpdir(), "devstudio-web-"));
  t.after(async () => { await browser.close(); rmSync(out, { recursive: true, force: true }); });
  await build({ configFile: join(root, "apps/studio-web/vite.config.ts"), logLevel: "silent", build: { outDir: out, emptyOutDir: true } });
  delete process.env.DEVSTUDIO_NPM_TOKEN;

  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const repo = await studio.registerRepository(makeRepo(), "api", {});
  await studio.inspectRepository(repo.id);
  const ini = await studio.createInitiative("Release the api", "Add a health function", [repo.id], "feature");
  const plan = await studio.planInitiative(ini.id);
  const app = Fastify({ forceCloseConnections: true });
  await registerRoutes(app, studio);
  await app.register(fastifyStatic, { root: out, prefix: "/" });
  app.setNotFoundHandler((req, reply) => req.url.startsWith("/api") ? reply.code(404).send({ error: "not found" }) : reply.sendFile("index.html"));
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const shots = process.env.DEVSTUDIO_SHOTS;
  const see = (locator: any) => locator.waitFor({ state: "visible", timeout: 15_000 });

  for (const scheme of ["dark", "light"] as const) {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: scheme })).newPage();
    const problems: string[] = [];
    page.on("pageerror", (e: Error) => problems.push(e.message));
    await page.goto(`${base}/#/work/${ini.id}/plan`);
    await page.getByRole("button", { name: /Open details for/ }).first().click();
    await see(page.getByRole("heading", { name: "Publish as a package" }));
    await see(page.getByText("@acme/api").first());
    await page.getByRole("button", { name: "Publish this package…" }).click();
    await page.getByLabel("Registry address").fill("http://registry.example.com");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await see(page.getByText(/must use https/));
    await page.getByLabel("Registry address").fill("https://registry.example.com/");
    await page.getByLabel("Credential variable").fill("ACME_NPM_TOKEN");
    if (shots) await page.screenshot({ path: join(shots, `publish-edit-${scheme}.png`) });
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await see(page.getByText(/is published to/));
    assert.match(await page.locator(".drawer, [role=dialog]").first().innerText().catch(() => page.locator("body").innerText()), /registry\.example\.com/);
    await see(page.locator(".warnbox", { hasText: "ACME_NPM_TOKEN" }));
    await see(page.getByText(/is not set on this server/));
    if (shots) await page.screenshot({ path: join(shots, `publish-saved-${scheme}.png`) });
    await page.getByRole("button", { name: "Don’t publish" }).click();
    await see(page.getByRole("button", { name: "Publish this package…" }));
    assert.deepEqual(problems, []);
    await page.context().close();
  }
  assert.equal(studio.store.state.plans[plan.id].packages[0].spec.publish, undefined);

  // once approved the choice is read-only
  await (await fetch(`${base}/api/plans/${plan.id}/packages/${plan.packages[0].metadata.id}/publishing`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ registry: "https://registry.example.com/" }) })).json();
  studio.approvePlan(plan.id);
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await page.goto(`${base}/#/work/${ini.id}/plan`);
  await page.getByRole("button", { name: /Open details for/ }).first().click();
  await see(page.getByText(/is published to/));
  assert.equal(await page.getByRole("button", { name: "Change" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Don’t publish" }).count(), 0);
});

test("for a step over two repositories you choose which ones are packages", { timeout: 120_000 }, async t => {
  const playwright = loadPlaywright();
  if (!playwright) return t.skip("Playwright is not installed here");
  let browser: any;
  try { browser = await playwright.chromium.launch(); }
  catch (e: any) { return t.skip(`Chromium could not start here: ${String(e.message).split("\n")[0]}`); }
  const out = mkdtempSync(join(tmpdir(), "devstudio-web-"));
  t.after(async () => { await browser.close(); rmSync(out, { recursive: true, force: true }); });
  await build({ configFile: join(root, "apps/studio-web/vite.config.ts"), logLevel: "silent", build: { outDir: out, emptyOutDir: true } });
  const studio = await createPlatform({ dataDir: DATA, reconcile: false });
  const lib = await studio.registerRepository(makeRepo("lib"), "lib", {});
  const site = await studio.registerRepository(makeRepo("site", { name: "site", version: "1.0.0", private: true, scripts: { test: "node --test" } }), "site", {});
  await studio.inspectRepository(lib.id); await studio.inspectRepository(site.id);
  const ini = await studio.createInitiative("Library and site", "Change both together", [lib.id, site.id], "feature");
  const plan = await studio.planInitiative(ini.id);
  const [one, two] = plan.packages;
  one.spec.repositories = [{ ...one.spec.repositories[0], dir: "lib" }, { ...two.spec.repositories[0], dir: "site" }];
  one.spec.scope = { writable: ["lib/src/**", "site/src/**"], protected: [] };
  plan.packages.splice(1, 1);
  const app = Fastify({ forceCloseConnections: true });
  await registerRoutes(app, studio);
  await app.register(fastifyStatic, { root: out, prefix: "/" });
  app.setNotFoundHandler((req, reply) => req.url.startsWith("/api") ? reply.code(404).send({ error: "not found" }) : reply.sendFile("index.html"));
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const see = (locator: any) => locator.waitFor({ state: "visible", timeout: 15_000 });
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  await page.goto(`${base}/#/work/${ini.id}/plan`);
  await page.getByRole("button", { name: /Open details for/ }).first().click();
  await page.getByRole("button", { name: "Publish a package…" }).click();
  await see(page.getByLabel("Publish lib"));
  assert.equal(await page.getByLabel("Publish site").isDisabled(), true, "a private package cannot be chosen");
  assert.equal(await page.getByRole("button", { name: "Save", exact: true }).isDisabled(), true, "nothing is chosen yet");
  await page.getByLabel("Publish lib").check();
  await page.getByLabel("Registry address").fill("https://registry.example.com/");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await see(page.getByText(/is published to/));
  assert.deepEqual(plan.packages[0].spec.publish?.repositories, [lib.id]);
  assert.ok(plan.packages[0].spec.acceptance.includes("version_raised"));
});
