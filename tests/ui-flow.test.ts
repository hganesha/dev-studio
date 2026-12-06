import { DATA } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { build } from "vite";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { registerRoutes } from "../apps/control-plane/src/routes.ts";
import { packageKey } from "../packages/persistence/store.ts";
import { compileToolManifest, toolGrant } from "../packages/studio-tools/registry.ts";
import { dispatchable, ELIGIBILITY_LABEL, previewReadiness, runnerCounts, runnerEligibility, smallestWorkload } from "../apps/studio-web/src/runnerReadiness.ts";
import { PROVENANCE_LABELS, provenanceRows } from "../apps/studio-web/src/provenance.ts";
import { checkLabel } from "../apps/studio-web/src/ui.tsx";
import { expiryWords, groupAttempts } from "../apps/studio-web/src/views/Cockpit.tsx";
import { groupChildren } from "../apps/studio-web/src/views/ChildSessions.tsx"; // wave3-B4
import { TOOL_INTEGRATIONS } from "../apps/studio-web/src/toolWords.ts"; // wave3 merge
import { STUDIO_TOOL_ATTACHMENTS } from "../packages/studio-tools/registry.ts"; // wave3 merge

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

// The Calm baseline's read models, checked without a browser so they hold even where Chromium cannot start.
test("calm baseline: readiness, provenance, check wording and retries read honestly", () => {
  const runner = (runnerId: string, extra: object = {}) => ({ runnerId, status: "ready", capacity: { cpu: 8, memoryGB: 32 }, reserved: { cpu: 2, memoryGB: 4 }, ...extra });
  const inventory = [runner("local"), runner("remote-1", { executionUnavailable: "runner job channel is offline or disabled" }), runner("gone", { status: "offline" }),
    ...Array.from({ length: 9 }, (_, i) => runner(`vmss-0${i}`, { declaredOnly: true }))];
  assert.deepEqual(runnerCounts(inventory), { ready: 1, connected: 3, offline: 1, declared: 9, reservedCpu: 6, liveCpu: 24 },
    "declared members add nothing to ready capacity; only live, eligible registrations are ready");
  assert.deepEqual(inventory.filter(dispatchable).map(r => r.runnerId), ["local"]);
  assert.deepEqual(previewReadiness("local", inventory), { ready: true });
  for (const id of ["vmss-00", "remote-1", "gone", "unknown", "unbound"]) assert.equal(previewReadiness(id, inventory).ready, false, `${id} is preview only`);
  assert.match((previewReadiness("vmss-00", inventory) as { reason: string }).reason, /declared pool member/);

  assert.equal(checkLabel("no_secrets_added"), "No known secret patterns found", "the check is a known-pattern scan, so it says so");
  assert.equal(checkLabel("no_new_critical_findings"), "No known secret patterns found");

  const rows = provenanceRows({ harness: "fixture" } as any, { sourceBaseline: "abcdef0123456789", environmentDigest: "sha256:0123456789abcdef0123", workPackageRevision: 1 } as any);
  assert.deepEqual(rows.map(([label]) => label), [...PROVENANCE_LABELS]);
  const value = Object.fromEntries(rows);
  assert.equal(value["Source commit"], "abcdef012345…");
  assert.equal(value["Agent"], "fixture");
  for (const gap of ["Model", "Model tier", "Image", "Runner", "Task brief", "Policy decision"]) assert.equal(value[gap], undefined, `${gap} is an explicit gap`);
  assert.equal(value["Upstream inputs"], "None", "no upstream input is a recorded fact, not a gap");

  const grouped = groupAttempts([{ workPackageId: "WP-02", attempt: 1 }, { workPackageId: "WP-01", attempt: 2 }, { workPackageId: "WP-01", attempt: 1 }, { workPackageId: "WP-01", attempt: 3 }]);
  assert.deepEqual(grouped.map(g => [g.step, g.latest.attempt, g.earlier.map(e => e.attempt)]), [["WP-02", 1, []], ["WP-01", 3, [2, 1]]]);
});

// wave3-B4: the subagent tree's read model, and the approval card's expiry words, without a browser
test("subagents group under their parent attempt in order, and an approval says when it expires", () => {
  const ev = (eventId: string, payload: object) => ({ eventId, eventType: "agent.message", timestamp: "2026-12-01T10:00:00.000Z", payload });
  const events = [ev("1", { text: "parent" }), ev("2", { text: "a1", child: { id: "a", label: "Alpha" } }), ev("3", { text: "b1", child: { id: "b" } }),
    ev("4", { text: "a2", kind: "completed", child: { id: "a" } }), ev("5", { text: "b2", level: "error", child: { id: "b", label: "Beta" } })];
  const live = groupChildren(events, true);
  assert.deepEqual(live.own.map(e => e.eventId), ["1"]);
  assert.deepEqual(live.children.map(c => [c.id, c.label, c.state, c.events.map(e => e.eventId)]), [["a", "Alpha", "done", ["2", "4"]], ["b", "Beta", "failed", ["3", "5"]]]);
  assert.deepEqual(groupChildren([ev("6", { text: "c", child: { id: "c" } })], false).children.map(c => [c.label, c.state]), [["c", "stopped"]]);
  assert.deepEqual(groupChildren([ev("7", { text: "only the parent" })], true).children, [], "no child events: no tree to draw");
  // wave3 merge: the Run view's list of tool integrations is chunk A's attachment table
  assert.deepEqual([...TOOL_INTEGRATIONS].sort(), Object.keys(STUDIO_TOOL_ATTACHMENTS).sort());
  // wave3 merge: an ACP bridge reports the subagent's lifecycle in data.subagent.state (chunk A)
  const acp = (eventId: string, id: string, state: object) => ev(eventId, { text: "x", child: { id }, data: { subagent: { state } } });
  assert.deepEqual(groupChildren([acp("8", "d", { state: "running" }), acp("9", "d", { state: "idle", stopReason: "completed" }),
    acp("10", "f", { state: "idle", stopReason: "failed" }), acp("11", "x", { state: "idle", stopReason: "cancelled" }), acp("12", "r", { state: "running" })], true)
    .children.map(c => [c.id, c.state]), [["d", "done"], ["f", "failed"], ["x", "stopped"], ["r", "working"]]);
  const now = Date.parse("2026-12-01T10:00:00.000Z");
  assert.match(expiryWords("2026-12-01T10:30:00.000Z", now), /\(in about 30 min\)\. If no one answers by then, Studio refuses it and the agent carries on without it\.$/);
  assert.match(expiryWords("2026-12-01T10:00:20.000Z", now), /in under a minute/);
});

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
    // with no repository the footer names the next step instead of claiming to be ready
    await see(button("Add a repository to run"));
    assert.equal(await page.getByText("Ready to run", { exact: true }).count(), 0, "nothing can run without a repository");
    await shot("01-launchpad-empty");
    await page.getByText("Developer", { exact: true }).click();
    await button("Load conformance fixtures").click();
    const repo = page.getByRole("checkbox", { name: /node-service/ });
    await see(repo);
    await button("Add a repository to run").waitFor({ state: "detached", timeout: 15_000 });
    await repo.check();
    await page.getByRole("textbox", { name: "What should change?" }).fill("Add farewell and emphasis helpers to the greeting service.");
    await page.getByText("Advanced options").click();
    await page.getByLabel("Kind of work").selectOption("demo");
    await shot("02-launchpad-filled");
    await button("Make a plan").click();
  });

  await t.test("the step drawer is a named dialog that takes focus, keeps it, and gives it back", async () => {
    await see(button("Approve and start"));
    const row = page.getByRole("button", { name: /^Open details for .*Farewell helper/ });
    const inDialog = () => page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'));
    // open it from the keyboard, move through it with Tab, and close it with Escape
    await row.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: /Farewell helper/ });
    await see(dialog);
    assert.equal(await dialog.getAttribute("aria-modal"), "true");
    assert.ok(await inDialog(), "opening the drawer moves focus into it");
    for (let i = 0; i < 30; i++) { await page.keyboard.press("Tab"); assert.ok(await inDialog(), `Tab ${i + 1} stays inside the drawer`); }
    await page.keyboard.press("Shift+Tab");
    assert.ok(await inDialog(), "Shift+Tab stays inside the drawer");
    await shot("03a-step-drawer");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    assert.ok(await row.evaluate((el: Element) => el === document.activeElement), "focus returns to the step that opened the drawer");
    // the Close button returns focus the same way
    await row.click();
    await see(dialog);
    await dialog.getByRole("button", { name: "Close details" }).click();
    await dialog.waitFor({ state: "detached" });
    assert.ok(await row.evaluate((el: Element) => el === document.activeElement), "focus returns after Close too");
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
    // Settings tabs that moved keep their links
    await at("settings/model-tiers", /#\/settings\/agents$/);
    await see(page.getByText(/Each step is rated low, medium or high/));
    await see(page.getByText("What each agent can do"));
    await see(page.getByRole("heading", { name: "Execution profiles", exact: true })); // wave2-B2
    await at(`settings/repositories?id=${ini.repositoryIds[0]}`, new RegExp(`#/settings/projects\\?id=${ini.repositoryIds[0]}$`));
    await at("repositories", /#\/settings\/projects/);
    const tab = (name: string) => page.locator(".settings-head").getByRole("button", { name, exact: true });
    await see(tab("Projects and repositories"));
    for (const label of ["Prompts", "Agents", "Environments", "Registry and scanners", "Connections", "Governance"]) await see(tab(label));
    await tab("Connections").click();
    await see(page.getByText("Register a GitHub App", { exact: true }));
    await see(page.getByRole("heading", { name: "Model providers", exact: true })); // wave2-B2
    await see(page.getByText("Add a model connection", { exact: true }));
    await see(page.getByRole("heading", { name: "Tool connections", exact: true })); // wave3-B2
    await see(page.getByText(/Connect a GitHub App and bind a repository above first/)); // wave3-B2
    await at("launchpad", /#\/work$/);
    await see(page.getByRole("heading", { name: "Work", exact: true }));
  });

  await t.test("a finished attempt shows its outcome; the event stream is a small separate indicator", async () => {
    await page.goto(`${base}/#/work/${ini.id}/run`);
    const indicator = page.locator(".conn-indicator");
    await see(indicator);
    const card = page.locator(".card", { has: indicator });
    await see(card.locator(".badge", { hasText: "Done" }));
    assert.match(await indicator.innerText(), /^Event log (loaded|offline)$/, "a finished attempt is never called live");
    assert.equal(await page.getByText("Live", { exact: true }).count(), 0);
    await see(page.getByText(/^Finished/).first());
  });

  await t.test("review names the secret check for what it does and shows inputs and provenance with explicit gaps", async () => {
    await page.goto(`${base}/#/work/${ini.id}/review`);
    await see(page.getByText("All checks passed").first());
    assert.equal(await page.getByText("No secrets added").count(), 0, "the old, overstated wording is gone");
    // the step opened by default is the first one, at its accepted attempt (as the Review tab picks it)
    const opened = page.locator("details.step-change[open]").first();
    const summary = await (await fetch(`${base}/api/initiatives/${ini.id}/summary`)).json() as any;
    const tries = (await (await fetch(`${base}/api/executions`)).json() as any[])
      .filter(e => e.planId === ini.planId && e.workPackageId === summary.packages[0].id && (e.changeSetId || e.evidenceRef)).sort((a, b) => b.attempt - a.attempt);
    const pick = tries.find(e => e.state === "Succeeded") ?? tries[0];
    const detail = await (await fetch(`${base}/api/executions/${pick.executionId}`)).json() as any;
    if (detail.evidence.acceptanceValidation.checks.some((c: any) => c.name === "no_secrets_added")) await see(opened.getByText("No known secret patterns found").first());
    await opened.getByText("Execution inputs and provenance").click();
    const gaps = provenanceRows(detail.execution, detail.evidence, detail.environment).filter(([, v]) => v === undefined).map(([label]) => label);
    if (gaps.length) {
      await see(opened.getByText("Not recorded for this attempt:"));
      assert.equal(await opened.locator("dd", { hasText: /^Not recorded$/ }).count(), gaps.length, `each gap says Not recorded: ${gaps.join(", ")}`);
    }
    for (const label of PROVENANCE_LABELS) await see(opened.locator("dt", { hasText: new RegExp(`^${label}$`) }));
    await shot("06a-review-provenance");
  });

  await t.test("the Deliver tab reads one snapshot, so Delivered never sits beside a batch still combining", async () => {
    const view = await (await fetch(`${base}/api/initiatives/${ini.id}/delivery`)).json() as any;
    assert.equal(view.summary.stage, "done");
    const all = [...(view.group?.batches ?? []), ...view.batches];
    assert.ok(all.length > 0 && all.every((b: any) => !["queued", "integrating"].includes(b.state)), "nothing is still combining in a delivered task");
    assert.ok(view.deliveries.length > 0);
    await page.goto(`${base}/#/work/${ini.id}/deliver`);
    await see(page.getByRole("heading", { name: "Delivered", exact: true }));
    assert.equal(await page.locator(".badge", { hasText: /^(Combining|Waiting)$/ }).count(), 0);
  });

  await t.test("runners count only live, eligible registrations as ready; declared members stay in sizing", async () => {
    const inventory = await (await fetch(`${base}/api/runners`)).json() as any;
    const counts = runnerCounts(inventory.runners);
    await page.goto(`${base}/#/runners`);
    const glance = page.locator(".glance > div").first();
    await see(glance);
    assert.equal(await glance.locator("b").innerText(), String(counts.ready));
    assert.match(await glance.locator("span").innerText(), new RegExp(`^of ${counts.connected} connected runners? ready`));
    if (counts.declared) {
      const sizing = page.locator(".card", { hasText: "How many VMs would I need?" });
      await see(sizing.getByText(/^Planned capacity: \d+ declared pool members?/));
      assert.equal(await page.locator(".card", { hasText: "Where agents can run" }).getByText(/Declared, not connected/).count(), 0, "declared members are not listed as places to run");
    }
    await shot("12-runners");
  });

  // wave2-B5: a declared target compiles but is not a connected runner
  await t.test("a preview on a declared cloud target says Configured, runner offline, not Can run now", async () => {
    await page.goto(`${base}/#/environments`);
    await see(page.locator(".verdict").first());
    await page.getByText("More options").click();
    await page.getByRole("button", { name: "Dedicated", exact: true }).click();
    const verdict = page.locator(".verdict", { hasText: "Configured, runner offline." });
    await see(verdict);
    assert.doesNotMatch(await verdict.innerText(), /^Can run now\./);
    assert.match(await verdict.innerText(), /no runner daemon has connected there yet/);
    await see(verdict.getByRole("link", { name: "Connect a runner" }));
    await shot("13-environment-preview-only");
  });

  // a task across two repositories: api is changed first, and web waits for it to be integrated
  const multi = await (async () => {
    const repoAt = (name: string, files: Record<string, string>) => {
      const dir = join(DATA, "multi", name); mkdirSync(join(dir, "src"), { recursive: true });
      for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
      const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]);
      git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "init");
      return dir;
    };
    const manifest = (name: string) => JSON.stringify({ name, type: "module", scripts: { test: "node --test" } });
    const api = await studio.registerRepository(repoAt("api", { "package.json": manifest("api"), "src/version.js": "export const v = 1;\n" }), "api", {});
    const web = await studio.registerRepository(repoAt("web", { "package.json": manifest("web"), "src/app.js": "export const app = 1;\n" }), "web", {});
    await studio.inspectRepository(api.id); await studio.inspectRepository(web.id);
    const task = await studio.createInitiative("Show service health", "Add a health helper to api and show it in web", [api.id, web.id], "feature");
    const plan = await studio.planInitiative(task.id);
    const [producer, consumer] = plan.packages;
    producer.spec.title = "Health helper"; consumer.spec.title = "Status panel";
    consumer.spec.dependencies = [{ package: producer.metadata.id, kind: "artifact", condition: "integrated" }];
    for (const [w, path, content] of [[producer, "src/health.js", "export const health = () => 'ok';\n"], [consumer, "web/src/status.js", "export const status = () => 'up';\n"]] as const) {
      w.spec.execution.preferredHarness = "fixture"; w.spec.execution.fallbackHarnesses = ["fixture"];
      w.spec.execution.fixture = { edits: [{ path, content }] };
      w.spec.scope = { writable: [path.replace(/^web\//, "")], protected: [] }; // scope is relative to the step's own repository
    }
    return task;
  })();

  await t.test("a task across two repositories names the repository of each step and runs them in order", async () => {
    await page.goto(`${base}/#/work/${multi.id}`);
    await see(button("Approve and start"));
    await see(page.getByText("Starts after: Health helper"));
    assert.equal(await page.locator(".repo-chip", { hasText: "api" }).count(), 1, "the api step is labelled");
    assert.equal(await page.locator(".repo-chip", { hasText: "web" }).count(), 1, "the web step is labelled");
    await shot("09-two-repos-plan");
    await button("Approve and start").click();
    const deliver = button("Deliver changes");
    const done = page.getByText("Delivered.", { exact: true });
    let rounds = 0, reviewed = false;
    for (; rounds < 6; rounds++) {
      await Promise.race([deliver.waitFor({ state: "visible", timeout: 60_000 }), done.waitFor({ state: "visible", timeout: 60_000 })]);
      if (await done.isVisible()) break;
      if (!reviewed) { await see(page.locator(".repo-chip").first()); reviewed = true; await shot("10-two-repos-review"); }
      await deliver.click();
      await deliver.waitFor({ state: "hidden", timeout: 15_000 });
    }
    await see(done);
    assert.ok(rounds >= 2, "the dependent step could only start after the first repository's change was integrated");
    await see(page.getByText("2 of 2 steps done"));
    await shot("11-two-repos-done");
    const created = Object.values(studio.store.state.deliveries).filter(d => d.outcome === "created" && studio.store.state.batches[d.batchId ?? ""]?.initiativeId === multi.id);
    assert.equal(created.length, 2, "each repository received its own delivery");
  });

  // a task with a retried step and an agent waiting on a question, seeded directly (no agent runs)
  await t.test("attention links open the exact attempt and request, and retries sit under their step", async () => {
    const task = await studio.createInitiative("Seeded retries and a question", "Seeded attempts for the Run tab", ini.repositoryIds, "demo");
    const plan = await studio.planInitiative(task.id);
    studio.approvePlan(plan.id);
    const [first, second] = plan.packages;
    const iso = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000).toISOString();
    studio.store.mutate(s => {
      const add = (executionId: string, wp: typeof first, attempt: number, state: any, secondsAgo: number) => {
        s.executions[executionId] = { executionId, attempt, workPackageId: wp.metadata.id, planId: plan.id, initiativeId: task.id, harness: "fixture", state,
          idempotencyKey: executionId, startedAt: iso(secondsAgo), endedAt: state === "Running" ? undefined : iso(secondsAgo - 5), steering: [], ...(state === "Failed" && { error: "tests failed" }) };
      };
      add("EX-SEED-1", first, 1, "Failed", 120);
      add("EX-SEED-2", first, 2, "Succeeded", 60);
      add("EX-SEED-3", second, 1, "Running", 30);
      s.packageStates[packageKey(plan.id, first.metadata.id)].state = "IntegrationQueued";
      s.packageStates[packageKey(plan.id, second.metadata.id)].state = "Running";
    });
    const question = { id: "INT-SEED", kind: "question", questions: [{ id: "q", question: "Which greeting should it use?", options: [{ label: "Hello" }], allowOther: true }] };
    const pending = studio.engine.pendingInteractions.bind(studio.engine);
    studio.engine.pendingInteractions = ((id: string) => id === "EX-SEED-3" ? [question] : pending(id)) as typeof studio.engine.pendingInteractions;
    t.after(() => { studio.engine.pendingInteractions = pending; });

    await page.goto(`${base}/#/work`);
    const entry = page.locator("a.list-row", { hasText: "is asking you a question" });
    await see(entry);
    assert.equal(await entry.getAttribute("href"), `#/work/${task.id}/run?pkg=${second.metadata.id}&ex=EX-SEED-3&interaction=INT-SEED`);
    await entry.click();
    await page.waitForFunction(() => document.activeElement?.id === "interaction-INT-SEED", undefined, { timeout: 15_000 });
    await see(page.getByText("Which greeting should it use?"));
    // the running attempt's connection is a small indicator beside its state, not its outcome
    const card = page.locator(".card", { has: page.locator(".conn-indicator") });
    await see(card.locator(".badge", { hasText: "Running" }));

    const steps = page.locator(".step-attempts");
    assert.equal(await steps.count(), 2, "one entry per step, not one per attempt");
    const retried = page.getByRole("group", { name: new RegExp(`^${first.metadata.id} `) });
    await see(retried);
    assert.match(await retried.locator("button").first().innerText(), /Attempt 2/);
    const earlier = retried.locator(".retry-row");
    assert.equal(await earlier.count(), 1);
    assert.match(await earlier.innerText(), /Attempt 1/);
    await earlier.click();
    await see(page.locator(".errbox", { hasText: "tests failed" }));
    await shot("11a-retries-grouped");

    // a link to a request that is no longer open says so instead of showing nothing
    await page.goto(`${base}/#/work/${task.id}/run?pkg=${second.metadata.id}&ex=EX-SEED-3&interaction=INT-ANSWERED`);
    await see(page.getByText("The request this link pointed to is no longer open", { exact: false }));
    // and a plan link for an older revision says which revision is shown
    await page.goto(`${base}/#/work/${task.id}/plan?plan=PLAN-OLD&revision=1`);
    await see(page.getByText(/The link you followed was for revision 1 of the plan/));
    studio.store.mutate(s => { s.executions["EX-SEED-3"].state = "Cancelled"; s.executions["EX-SEED-3"].endedAt = iso(0); s.initiatives[task.id].status = "cancelled"; });
  });

  // wave 1, B2: a second project, its own defaults, and a workspace policy lock
  const call = async (method: string, path: string, body: unknown) => {
    const res = await fetch(`${base}/api${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.ok(res.ok, `${method} ${path}: ${res.status} ${await res.clone().text()}`);
    return res.json() as Promise<any>;
  };
  await t.test("projects: Work offers a project selector, and Settings shows inherited, overridden and policy-locked defaults", async () => {
    await page.goto(`${base}/#/work`);
    await see(page.getByRole("heading", { name: "Work", exact: true }));
    assert.equal(await page.getByLabel("Project", { exact: true }).count(), 0, "with one project there is nothing to choose");
    await call("POST", "/projects", { id: "side", name: "Side project", repositoryIds: [] });
    await call("PUT", "/scopes/project/side/settings", { revision: 0, set: { decompose: true } });
    const workspace = await (await fetch(`${base}/api/scopes/workspace/default/settings`)).json() as any;
    await call("PUT", "/scopes/workspace/default/settings", { revision: workspace.revision, set: { rkp: null }, lock: { rkp: "Code study needs an approver" } });

    await page.goto(`${base}/#/settings/projects?project=side`);
    const defaults = page.locator(".card", { hasText: "Defaults for Side project" });
    await see(defaults.getByText("Overridden", { exact: true }));
    await see(defaults.getByText("Inherited", { exact: true }).first());
    await see(defaults.getByText("Policy locked", { exact: true }));
    await see(defaults.getByText(/Code study needs an approver/));
    await shot("b2-project-defaults");

    await page.goto(`${base}/#/work`);
    const picker = page.getByLabel("Project", { exact: true });
    await see(picker);
    await picker.selectOption("side");
    await see(page.getByText("No tasks yet. Describe a change above to get started."));
    await page.getByText("Advanced options").click();
    assert.equal(await page.getByRole("checkbox", { name: /Break into steps/ }).isChecked(), true, "the project's default is the starting choice");
    await see(page.getByText(/Inherited defaults: break into steps \(from the project\)/));
    await picker.selectOption("");
    await see(page.getByRole("link", { name: /Add farewell and emphasis helpers/ }));
    await shot("b2-work-all-projects");
    // put the workspace back as the later checks expect it
    const locked = await (await fetch(`${base}/api/scopes/workspace/default/settings`)).json() as any;
    await call("PUT", "/scopes/workspace/default/settings", { revision: locked.revision, clear: ["rkp"], unlock: ["rkp"] });
  });

  // wave 2, B3: a project chooses ACP for the fixture on Settings → Agents, and its run offers only ACP's steering choices
  await t.test("agents: a project's integration choice is checked before it runs, and the run view steers an ACP run", async () => {
    await call("POST", "/projects", { id: "acp-run", name: "ACP project", repositoryIds: [ini.repositoryIds[0]] });
    await page.goto(`${base}/#/settings/agents`);
    const section = page.getByRole("region", { name: "How each agent connects" });
    await see(section.getByRole("heading", { name: "How each agent connects" }));
    await see(section.getByRole("row").filter({ hasText: "Fixture" }).getByText("ACP verified", { exact: true }));
    // each runner's probes, with when they ran
    const probes = section.locator(".card", { hasText: "What each runner found" });
    await see(probes.getByText("fixture.acp", { exact: true }));
    await section.getByLabel("Set integrations for").selectOption("project:acp-run");
    // an unverified protocol says why before anyone runs a task
    await section.getByLabel("Claude Code integration").selectOption("auto");
    await section.getByLabel("Claude Code protocol").selectOption("acp");
    await see(section.getByRole("status", { name: "Preflight for Claude Code" }).getByText(/ACP is not verified for claude/).first());
    await section.getByLabel("Claude Code integration").selectOption("__inherit");
    await section.getByLabel("Test fixture integration").selectOption("auto");
    await section.getByLabel("Test fixture protocol").selectOption("acp");
    await see(section.getByRole("status", { name: "Preflight for Test fixture" }).getByText(/Uses fixture\.acp/).first());
    await section.evaluate((el: HTMLElement) => el.scrollIntoView({ block: "start" }));
    await shot("b3-agent-integrations");
    await section.getByRole("button", { name: "Save" }).click();
    await page.waitForFunction(async () => (await (await fetch("/api/scopes/project/acp-run/settings")).json()).revision === 1, undefined, { timeout: 15_000 });
    const saved = await (await fetch(`${base}/api/scopes/project/acp-run/settings`)).json() as any;
    assert.deepEqual(saved.defaults.harnessIntegrations, { fixture: { integration: "auto", protocol: "acp" } });

    // a task in that project runs over ACP; the run view offers the next turn or an interruption, nothing else
    const task = await studio.createInitiative("Steer an ACP run", "Write notes.txt", [ini.repositoryIds[0]], "feature", { test: "true" }, undefined, undefined, undefined, undefined, "acp-run");
    const plan = await studio.planInitiative(task.id);
    const wp = plan.packages[0];
    wp.spec.scope = { writable: ["notes.txt"], protected: [] };
    wp.spec.execution = { ...wp.spec.execution, preferredHarness: "fixture", fallbackHarnesses: [], maxAttempts: 1, fixture: { stepDelayMs: 5, hangSeconds: 20 } };
    studio.approvePlan(plan.id);
    const ex = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture" });
    await page.goto(`${base}/#/work/${task.id}/run?ex=${ex.executionId}`);
    const steering = page.getByRole("group", { name: "How to send it" });
    await see(steering.getByRole("button", { name: "Interrupt and steer" }), 30_000);
    assert.equal(ex.integration?.id, "fixture.acp");
    await see(steering.getByRole("button", { name: "Queue for the next turn" }));
    assert.equal(await steering.getByRole("button", { name: "Send now" }).count(), 0, "ACP cannot add to an open turn");
    assert.equal(await steering.getByRole("button", { name: "Queue for the next attempt" }).count(), 0);
    await page.getByLabel("Tell the agent something").fill("Stop waiting and wrap up");
    await shot("b3-acp-steering");
    await steering.getByRole("button", { name: "Interrupt and steer" }).click();
    await see(page.getByRole("list", { name: "Instructions given" }).getByText(/Interrupt and steer · by studio-user/));
    const deadline = Date.now() + 20_000;
    while (!studio.ledger.query({ executionId: ex.executionId }).some(e => JSON.stringify(e.payload).includes("received steering: Stop waiting and wrap up"))) {
      assert.ok(Date.now() < deadline, "the ACP agent received the instruction after its turn was interrupted");
      await new Promise(r => setTimeout(r, 100));
    }
    assert.deepEqual(studio.store.state.executions[ex.executionId].steeringChoices?.map(c => [c.mode, c.by, c.delivery]), [["interrupt", "studio-user", "live"]]);

    // a headless CLI attempt only queues for the next attempt
    studio.store.mutate(s => {
      s.executions["EX-CLI"] = { executionId: "EX-CLI", attempt: 1, workPackageId: wp.metadata.id, planId: plan.id, initiativeId: task.id, harness: "claude", state: "Running",
        integration: { id: "claude.cli", requested: "auto", reason: "Default CLI integration" }, idempotencyKey: "EX-CLI", startedAt: new Date().toISOString(), steering: [] };
    });
    await page.goto(`${base}/#/work/${task.id}/run?ex=EX-CLI`);
    await see(steering.getByRole("button", { name: "Queue for the next attempt" }));
    assert.equal(await steering.getByRole("button").count(), 1, "a CLI offers one choice");
    await see(page.getByText(/claude\.cli cannot take instructions while it runs/));
    studio.store.mutate(s => { s.executions["EX-CLI"].state = "Cancelled"; s.executions["EX-CLI"].endedAt = new Date().toISOString(); s.initiatives[task.id].status = "cancelled"; });
  });

  // wave2-B4: a project skill profile, suggested from the scan, and its skills in the Plan drawer before approval
  await t.test("skill profile: Projects suggests one from the scan, and the Plan drawer lets an approver drop a profile skill", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shop-db-"));
    mkdirSync(join(dir, "migrations"));
    writeFileSync(join(dir, "migrations", "001_orders.sql"), "CREATE TABLE orders (id BIGSERIAL PRIMARY KEY, total NUMERIC NOT NULL);\n");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "shop-db", scripts: { test: "true" } }) + "\n");
    for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]]) execFileSync("git", args, { cwd: dir });
    const repo = await studio.registerRepository(dir, "shop-db", { projectId: "side" });
    await studio.inspectRepository(repo.id);

    await page.goto(`${base}/#/settings/projects?project=side`);
    const card = page.locator(".card", { hasText: "Skill profile" });
    await see(card.getByText("Suggested from the repository scan"));
    await see(card.getByText(/shop-db: SQL migrations present/).first());
    await card.getByRole("button", { name: "Use the suggestion" }).click();
    await see(card.getByRole("list", { name: "Profile skills" }).getByRole("listitem").filter({ hasText: "database.migration" }));
    await card.getByRole("button", { name: "Save", exact: true }).click();
    await see(card.getByText("Set here", { exact: true }));
    await shot("b4-skill-profile");

    // a plan in the project locks the profile's skills; the approver drops the migration before approving
    const task = await call("POST", "/initiatives", { title: "Orders total", objective: "Add an order total", repositoryIds: [repo.id], workflow: "feature", checks: { test: "true" }, projectId: "side" });
    await call("POST", `/initiatives/${task.id}/plan`, {});
    await page.goto(`${base}/#/work/${task.id}/plan`);
    await page.getByRole("button", { name: /^Open details for .*shop-db/ }).click();
    const dialog = page.getByRole("dialog");
    await see(dialog.getByText(/From the project skill profile, step 2 of 2/));
    await shot("b4-plan-drawer-profile");
    await dialog.getByRole("button", { name: "Drop from this step" }).nth(1).click();
    await see(dialog.getByText(/From the project skill profile, step 1 of 1/));
    assert.equal(await dialog.getByText("database.migration@1.1.0").count(), 0, "the dropped skill leaves the step");
    await page.keyboard.press("Escape");
  });

  // wave 3, B3: a project plans on a model connection's API; Work says where the snapshot goes, and a plan names its route
  await t.test("planning route: a project chooses an API route, Work says what is sent, and the plan names the route and model", async () => {
    const connection = await call("POST", "/model-connections", { name: "Planning gateway", provider: "openai", key: "sk-ui-fixture-0123456789abcdefghij" });
    // the result of a connection test, as Settings → Connections saves it (the browser suite calls no provider)
    studio.store.mutate(s => { s.modelConnections[connection.id].probe = { at: new Date().toISOString(), ok: true, models: ["gpt-plan-large", "gpt-plan-small"], detail: "The key works." }; });
    await page.goto(`${base}/#/settings/projects?project=side`);
    const defaults = page.locator(".card", { hasText: "Defaults for Side project" });
    await defaults.getByLabel("Defaults for Side project planning route", { exact: true }).selectOption({ label: "Planning gateway · Responses API" });
    await see(defaults.getByText(/Plans go to https:\/\/api\.openai\.com \(Responses API\)/));
    await defaults.getByLabel("Defaults for Side project planning route model").selectOption("gpt-plan-small");
    await see(defaults.getByRole("button", { name: "Test planning" }));
    await defaults.getByRole("button", { name: "Save", exact: true }).click();
    await see(defaults.getByText(/In effect: Planning gateway · gpt-plan-small/));
    await shot("b3-planning-route-settings");

    await page.goto(`${base}/#/work`);
    await page.getByLabel("Project", { exact: true }).selectOption("side");
    await page.getByText("Advanced options").click();
    const notice = page.getByRole("note", { name: "Where planning sends this task" });
    await see(notice.getByText(/Planning sends this task to Planning gateway/));
    await notice.getByText("What is sent").click();
    await see(notice.getByText(/No file contents/));
    await shot("b3-work-planning-notice");
    await page.getByLabel("Project", { exact: true }).selectOption(""); // Work lists every project again for the later checks

    // a plan made on the route names it, and the model that answered
    const plan = Object.values(studio.store.state.plans).find(p => studio.store.state.initiatives[p.initiativeId]?.projectId === "side" && !p.approved)!;
    studio.store.mutate(s => { s.plans[plan.id].plannerRoute = { kind: "api", source: "project", connectionId: connection.id, provider: "openai",
      origin: "https://api.openai.com", model: "gpt-plan-small", reportedModel: "gpt-plan-small-2026-11-01" }; });
    await page.goto(`${base}/#/work/${plan.initiativeId}/plan`);
    await see(page.getByText("Planned by", { exact: true }));
    await see(page.getByText("gpt-plan-small-2026-11-01", { exact: true }));
    await shot("b3-plan-route");
    const settings = await (await fetch(`${base}/api/scopes/project/side/settings`)).json() as any;
    await call("PUT", "/scopes/project/side/settings", { revision: settings.revision, clear: ["plannerRoute"] });
  });

  // wave 2 merge: chunk A's Studio tools in the Plan drawer, Run and Review, and the words for a tool that stopped an attempt
  await t.test("tools: the Plan drawer lists a step's Studio tools, Run and Review show each call, and a blocked tool says what to do", async () => {
    const task = await studio.createInitiative("Read the spec through Studio tools", "Write notes.txt", [ini.repositoryIds[0]], "feature", { test: "true" });
    const plan = await studio.planInitiative(task.id);
    const wp = plan.packages[0];
    wp.spec.toolGrants = [toolGrant("package.get_spec"), { ...toolGrant("contract.get_schema"), required: false }];
    wp.spec.scope = { writable: ["notes.txt"], protected: [] };
    wp.spec.execution = { ...wp.spec.execution, preferredHarness: "fixture", fallbackHarnesses: [], maxAttempts: 1, fixture: { stepDelayMs: 5, edits: [{ path: "notes.txt", content: "ok\n" }] } };
    await page.goto(`${base}/#/work/${task.id}/plan`);
    await page.getByRole("button", { name: /^Open details for / }).first().click();
    const drawer = page.getByRole("region", { name: "Studio tools" });
    await see(drawer.getByText("package.get_spec@1"));
    await see(drawer.getByText("Required", { exact: true }));
    await see(drawer.getByText("Optional", { exact: true }));
    await see(drawer.getByText(/A required tool needs one of these agents: fixture\.cli, fixture\.acp/));
    await shot("merge-plan-tools");
    await page.keyboard.press("Escape");

    // a native fixture run attaches Studio's server and calls both tools
    studio.approvePlan(plan.id);
    const ex = await studio.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture", runnerId: studio.local.runnerId });
    const deadline = Date.now() + 60_000;
    while (!["Succeeded", "Failed", "Cancelled"].includes(ex.state)) { assert.ok(Date.now() < deadline, "the run finishes"); await new Promise(r => setTimeout(r, 100)); }
    assert.equal(ex.state, "Succeeded", ex.error);
    assert.equal(ex.tools?.invocations.length, 2);
    await page.goto(`${base}/#/work/${task.id}/run?ex=${ex.executionId}`);
    const summary = page.getByText("Tools: Attached · 2 calls, 2 succeeded", { exact: true });
    await see(summary);
    await summary.click();
    const calls = page.getByRole("table", { name: "Tool calls" });
    // the app's shared badge says "Done" for a call that succeeded
    await see(calls.getByRole("row").filter({ hasText: "package.get_spec@1" }).getByText("Done", { exact: true }));
    await see(calls.getByRole("row").filter({ hasText: "contract.get_schema@1" }).getByText("Done", { exact: true }));
    await see(page.getByText(/MCP initialize and tools\/list matched the approved catalog/));
    await see(page.getByText("Probe passed", { exact: true }));
    await shot("merge-run-tools");
    await page.goto(`${base}/#/work/${task.id}/review`);
    const step = page.locator("details.step-change").filter({ hasText: "attempt 1" }).first();
    await see(step);
    if (!await step.evaluate((d: HTMLDetailsElement) => d.open)) await step.locator("summary").first().click();
    await see(step.getByText("Tools: Attached · 2 calls, 2 succeeded", { exact: true }));

    // the same step placed where Studio cannot relay a required tool: the reason names the tool and says what to do
    const reason = compileToolManifest(studio.store.state.plans[plan.id], wp.metadata.id, "EX-TOOLS-BLOCKED", null, "docker").blockedReasons[0];
    assert.equal(reason, "Required Studio tool package.get_spec has no relay on the docker runtime");
    studio.store.mutate(s => {
      s.executions["EX-TOOLS-BLOCKED"] = { executionId: "EX-TOOLS-BLOCKED", attempt: 2, workPackageId: wp.metadata.id, planId: plan.id, initiativeId: task.id, harness: "fixture",
        state: "Failed", error: reason, blocked: { reasons: [reason] }, tools: { manifestDigest: "sha256:" + "0".repeat(64), attached: [], invocations: [] },
        idempotencyKey: "EX-TOOLS-BLOCKED", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), steering: [] } as any;
    });
    await page.goto(`${base}/#/work/${task.id}/run?ex=EX-TOOLS-BLOCKED`);
    const note = page.getByRole("note").filter({ hasText: reason });
    await see(note);
    await see(note.getByText(/Studio could not open its tool relay on this runtime/));
    await see(page.getByText("Tools: Stopped before the first turn", { exact: true }));
    await shot("merge-run-tool-blocked");
    studio.store.mutate(s => { s.initiatives[task.id].status = "cancelled"; });
  });

  // ── wave2-B5: the four eligibility words and three attention links. A seeded runner daemon on the dedicated-VM runtime (which no
  // runner on this machine offers) makes each word the same on any host. It runs after every real dispatch above, so nothing is
  // ever placed on it, and it is left offline for the layout checks below.
  const B5 = "b5-dedicated";
  const b5Runner = (extra: object = {}) => studio.store.mutate(s => {
    s.runners[B5] = { runnerId: B5, poolId: "b5", platform: { os: "linux", architecture: "amd64" }, runtimes: ["dedicated-vm"], installedComponents: [], cachedImages: [],
      capacity: { cpu: 8, memoryGB: 32, diskGB: 128 }, hardwareCapabilities: [], securityProfiles: ["standard", "dedicated", "restricted"],
      networkProfiles: ["restricted", "approved-registry", "approved-model-endpoints"], status: "ready", jobTransport: "pull-v1",
      lastHeartbeat: new Date().toISOString(), ...extra } as any;
  });
  const b5Live = (extra: object = {}) => { b5Runner(extra); studio.remoteJobs.claim(B5); }; // its job channel answered just now
  const previewDedicated = async () => {
    await page.goto(`${base}/#/environments`);
    await page.reload();
    await see(page.locator(".verdict").first());
    await page.getByText("More options").click();
    await page.getByRole("button", { name: "Dedicated", exact: true }).click();
  };
  const runnerRow = (id: string) => page.locator("tr", { has: page.locator("b", { hasText: new RegExp(`^${id}$`) }) });

  await t.test("Environment Center says Can run now, Waiting for capacity or Needs setup from the scheduler's own checks", async () => {
    b5Live();
    await previewDedicated();
    const can = page.locator(".verdict", { hasText: "Can run now." });
    await see(can);
    assert.match(await can.innerText(), /a dedicated VM/);
    await shot("b5-environment-can-run");
    const [, cpu, memoryGB] = /(\d+(?:\.\d+)?) vCPU, (\d+(?:\.\d+)?) GB memory/.exec(await can.innerText())!.map(Number);

    // leases on the runner hold all but less than the smallest workload: it fits once one ends
    const held = Object.values(studio.store.state.executions).find(e => e.environmentId && studio.store.state.environments[e.environmentId]?.compiled?.physicalPlan)!;
    const r = studio.store.state.environments[held.environmentId!].compiled!.physicalPlan!.resources;
    const leases = Math.max(Math.ceil(cpu / r.cpu), Math.ceil(memoryGB / r.memoryGB));
    const at = new Date().toISOString(), until = new Date(Date.now() + 3600_000).toISOString();
    studio.store.mutate(s => {
      for (let i = 0; i < leases; i++) s.leases[`LEASE-B5-${i}`] = { leaseId: `LEASE-B5-${i}`, executionId: held.executionId, runnerId: B5, status: "active", fencingToken: i + 1,
        environmentDigest: "", environmentRevision: 1, runtimeId: "", workspaceId: "", resourceBindings: [], credentialBindings: [], issuedAt: at, expiresAt: until, readinessEvidenceRef: "" } as any;
    });
    b5Live({ capacity: { cpu: leases * r.cpu + 1, memoryGB: leases * r.memoryGB + 1, diskGB: 128 } });
    await previewDedicated();
    const waiting = page.locator(".verdict", { hasText: "Waiting for capacity." });
    await see(waiting);
    assert.match(await waiting.innerText(), /b5-dedicated fits it once a run ends: active leases hold/);
    await shot("b5-environment-waiting");
    await waiting.getByRole("link", { name: `Open ${B5} in Runner Center` }).click();
    const pinned = page.locator(".card.pinned", { hasText: `Runner ${B5}` });
    await see(pinned.getByText("Waiting for capacity", { exact: true }));
    await see(pinned.getByText(/Queued work starts as soon as an active lease below ends/));

    // a repository no runner can build for
    await page.goto(`${base}/#/environments`);
    await see(page.locator(".verdict").first());
    await page.locator("label.field", { has: page.locator(".field-l", { hasText: /^Repository$/ }) }).locator("select").selectOption({ label: "swift-app" });
    await see(page.locator(".verdict", { hasText: "Needs setup." }));
    await shot("b5-environment-needs-setup");
  });

  await t.test("Runner Center and Settings → Environments give each runner and environment one of the four words", async () => {
    b5Live({ capacity: studio.store.state.runners[B5].capacity });
    // a daemon that registered without the job transport needs a newer daemon
    studio.store.mutate(s => { s.runners["b5-old"] = { ...s.runners[B5], runnerId: "b5-old", runtimes: ["docker"], jobTransport: undefined, lastHeartbeat: new Date().toISOString() }; });
    await page.goto(`${base}/#/runners`);
    await see(runnerRow(B5));
    const inventory = await (await fetch(`${base}/api/runners`)).json() as any;
    const smallest = smallestWorkload(inventory.profiles);
    const words = new Set<string>();
    for (const r of inventory.runners.filter((x: any) => !x.declaredOnly)) {
      const word = ELIGIBILITY_LABEL[runnerEligibility(r, smallest).state];
      words.add(word);
      await see(runnerRow(r.runnerId).getByText(word, { exact: true }));
    }
    assert.ok(words.has("Waiting for capacity") && words.has("Needs setup"), "the seeded runners show the words they were set up for");
    await see(runnerRow("b5-old").getByText(/does not take jobs from Studio/));
    await page.getByText(/^Planned capacity: /).click();
    await see(runnerRow("azure-dedicated-vm-01").getByText("Configured, runner offline", { exact: true }));
    await shot("b5-runners");

    await call("PUT", "/settings/environments/b5-pool", { name: "B5 pool", runtime: "remote", pool: "b5" });
    await call("PUT", "/settings/environments/b5-gpu", { name: "GPU pool", runtime: "remote", pool: "gpu-none" });
    await page.goto(`${base}/#/settings/environments`);
    const block = (name: string) => page.locator(".owner-block", { hasText: name });
    await see(block("B5 pool").getByText("Waiting for capacity", { exact: true }));
    await see(block("GPU pool").getByText("Needs setup", { exact: true }));
    await see(block("GPU pool").getByText(/No runner daemon in the pool gpu-none is registered or declared/));
    await see(page.locator(".owner-block", { has: page.locator("b", { hasText: /^b5-old$/ }) }).getByText("Needs setup", { exact: true }));
    await shot("b5-settings-environments");
    studio.store.mutate(s => { for (const id of Object.keys(s.leases)) if (id.startsWith("LEASE-B5-")) s.leases[id].status = "released"; delete s.runners["b5-old"]; });
    assert.ok((await fetch(`${base}/api/settings/environments/b5-gpu`, { method: "DELETE" })).ok);
  });

  await t.test("attention links: a lost runner, an unanswered approval and a partial rollback each open the place to act", async () => {
    b5Runner({ status: "offline" });
    const task = await studio.createInitiative("Seeded runner loss", "Seeded attention for wave 2 B5", ini.repositoryIds, "demo");
    const plan = await studio.planInitiative(task.id);
    studio.approvePlan(plan.id);
    const [first, second] = plan.packages;
    studio.store.mutate(s => { s.plans[plan.id].executionTarget = { runnerId: B5, runtime: "dedicated-vm", platform: { os: "linux", architecture: "amd64" } }; });

    // steps waiting on the plan's runner: the place to act is that runner
    await page.goto(`${base}/#/work`);
    const waiting = page.locator("a.list-row", { hasText: `waiting to run on runner ${B5}, which is offline` });
    await see(waiting);
    assert.equal(await waiting.getAttribute("href"), `#/runners?runner=${B5}`);
    await waiting.click();
    const pinned = page.locator(".card.pinned", { hasText: `Runner ${B5}` });
    await see(pinned.getByText("Configured, runner offline", { exact: true }));
    await see(pinned.getByText(/Restart its daemon/));
    await shot("b5-attention-runner");

    // an attempt running on it, and an earlier attempt whose permission request nobody answered
    const iso = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000).toISOString();
    studio.store.mutate(s => {
      const add = (executionId: string, wp: typeof first, state: any, extra: object = {}) => {
        s.executions[executionId] = { executionId, attempt: 1, workPackageId: wp.metadata.id, planId: plan.id, initiativeId: task.id, harness: "fixture", state,
          idempotencyKey: executionId, startedAt: iso(60), ...(state !== "Running" && { endedAt: iso(30) }), steering: [], ...extra } as any;
      };
      add("EX-B5-RUN", first, "Running", { placement: { runnerId: B5, runtime: "remote" } });
      add("EX-B5-ASK", second, "Interrupted", { error: "controller restart" });
      s.packageStates[packageKey(plan.id, first.metadata.id)].state = "Running";
      s.packageStates[packageKey(plan.id, second.metadata.id)].state = "Interrupted";
    });
    studio.ledger.emitEvent({ eventType: "agent.approval.requested", initiativeId: task.id, executionId: "EX-B5-ASK", workPackageId: second.metadata.id,
      payload: { id: "INT-B5", kind: "approval", tool: "command", reason: "npm install" } });
    await page.goto(`${base}/#/work`);
    const lost = page.locator("a.list-row", { hasText: `was running on runner ${B5}, which is offline` });
    await see(lost);
    assert.equal(await lost.getAttribute("href"), `#/work/${task.id}/run?pkg=${first.metadata.id}&ex=EX-B5-RUN`);
    const lapsed = page.locator("a.list-row", { hasText: "a permission request (npm install) closed before anyone answered" });
    await see(lapsed);
    assert.equal(await lapsed.getAttribute("href"), `#/work/${task.id}/run?pkg=${second.metadata.id}&ex=EX-B5-ASK&interaction=INT-B5`);
    await shot("b5-attention-inbox");
    await lost.click();
    await see(page.getByRole("group", { name: new RegExp(`^${first.metadata.id} `) }).locator('button[aria-current="true"]'));
    await page.goto(`${base}/#/work`);
    await lapsed.click();
    await see(page.getByRole("group", { name: new RegExp(`^${second.metadata.id} `) }).locator('button[aria-current="true"]'));
    await see(page.getByText("The request this link pointed to is no longer open", { exact: false }));

    // a rollback that could not undo everything: the group, with what is left in place
    const at = new Date().toISOString();
    studio.store.mutate(s => {
      s.executions["EX-B5-RUN"].state = "Cancelled"; s.executions["EX-B5-ASK"].state = "Cancelled";
      for (const w of plan.packages) s.packageStates[packageKey(plan.id, w.metadata.id)].state = "Delivered";
      s.batches["BATCH-B5"] = { id: "BATCH-B5", initiativeId: task.id, changeSetIds: [], state: "published", repositoryId: ini.repositoryIds[0], groupId: "GROUP-B5", createdAt: at,
        steps: [{ step: "publish", ok: true, detail: "committed locally", at }] } as any;
      s.deliveryGroups["GROUP-B5"] = { id: "GROUP-B5", initiativeId: task.id, batchIds: ["BATCH-B5"], state: "partial", createdAt: at, updatedAt: at,
        detail: "web could not be delivered: HTTP 503. Some of it could not be undone and needs cleaning up by hand: node-service: the branch still has the delivered commit." };
    });
    await page.goto(`${base}/#/work`);
    const partial = page.locator("a.list-row", { hasText: "Part of the delivery is still in place." });
    await see(partial);
    assert.equal(await partial.getAttribute("href"), `#/work/${task.id}/deliver?group=GROUP-B5`);
    await partial.click();
    await see(page.getByRole("alert").filter({ hasText: "Part of this delivery is still in place." }));
    await see(page.locator(".now-line", { hasText: "The last delivery only partly went through." }));
    await shot("b5-attention-partial");
    studio.store.mutate(s => { s.initiatives[task.id].status = "cancelled"; });
  });

  // wave3-B4 (Calm Slice 3): a harness's own subagents under the parent attempt, and the approval card's expiry. No adapter
  // reports child events yet (chunk A adds them), so the ledger is seeded with what the engine records from AgentEvent.child.
  await t.test("subagents: Run and Review group a parent's two children under it, a parent with none says so, and an approval shows its expiry", async () => {
    const task = await studio.createInitiative("Seeded subagents", "Seeded child events for wave 3 B4", ini.repositoryIds, "demo");
    const plan = await studio.planInitiative(task.id);
    studio.approvePlan(plan.id);
    const [first, second] = plan.packages;
    const iso = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000).toISOString();
    studio.store.mutate(s => {
      const add = (executionId: string, wp: typeof first, extra: object = {}) => {
        s.executions[executionId] = { executionId, attempt: 1, workPackageId: wp.metadata.id, planId: plan.id, initiativeId: task.id, harness: "fixture", state: "Running",
          idempotencyKey: executionId, startedAt: iso(60), steering: [], evidenceRef: "artifact://sha256/none", ...extra } as any;
      };
      add("EX-B4-TREE", first);
      add("EX-B4-NONE", second);
      s.packageStates[packageKey(plan.id, first.metadata.id)].state = "Running";
      s.packageStates[packageKey(plan.id, second.metadata.id)].state = "Running";
    });
    const emit = (executionId: string, wp: typeof first, eventType: string, payload: object) =>
      studio.ledger.emitEvent({ eventType, initiativeId: task.id, executionId, workPackageId: wp.metadata.id, payload });
    const research = { id: "research", label: "Research the API", parentToolCallId: "delegate-1" };
    const review = { id: "review", label: "Review the change" };
    for (const [ex, wp] of [["EX-B4-TREE", first], ["EX-B4-NONE", second]] as const) emit(ex, wp, "agent.execution.started", { harness: "fixture", attempt: 1 });
    emit("EX-B4-TREE", first, "agent.message", { level: "info", kind: "message", text: "Parent is splitting the work" });
    emit("EX-B4-TREE", first, "agent.tool.started", { tool: "read", text: "docs/api.md", child: research });
    emit("EX-B4-TREE", first, "agent.message", { level: "info", kind: "message", text: "Research found two endpoints", child: research });
    emit("EX-B4-TREE", first, "agent.message", { level: "info", kind: "message", text: "Reviewer is reading the diff", child: review });
    emit("EX-B4-TREE", first, "agent.message", { level: "info", kind: "completed", text: "Research finished", child: research });
    emit("EX-B4-NONE", second, "agent.message", { level: "info", kind: "message", text: "Working alone" });
    const expiresAt = new Date(Date.now() + 12 * 60_000).toISOString();
    const approval = { id: "INT-B4", kind: "approval", tool: "command", command: "npm install", reason: "install dependencies", expiresAt };
    const pending = studio.engine.pendingInteractions.bind(studio.engine);
    studio.engine.pendingInteractions = ((id: string) => id === "EX-B4-TREE" ? [approval] : pending(id)) as typeof studio.engine.pendingInteractions;
    t.after(() => { studio.engine.pendingInteractions = pending; });

    await page.goto(`${base}/#/work/${task.id}/run?pkg=${first.metadata.id}&ex=EX-B4-TREE`);
    const tree = page.getByRole("list", { name: "Subagents" });
    await see(tree);
    const children = tree.getByRole("listitem");
    assert.equal(await children.count(), 2, "two children under the parent");
    const researchItem = page.getByRole("listitem", { name: "Subagent Research the API" });
    await see(researchItem.locator(".badge", { hasText: "Done" }));
    await see(page.getByRole("listitem", { name: "Subagent Review the change" }).locator(".badge", { hasText: "Working" }));
    await researchItem.locator("summary").click(); // a finished child starts folded
    assert.deepEqual(await researchItem.locator(".feed-row > span:last-child").allInnerTexts(), ["Reading docs/api.md", "Research found two endpoints", "Research finished"],
      "the child's own events, in order");
    const feed = page.locator(".card", { has: page.getByRole("heading", { name: "What the agent did" }) });
    await see(feed.getByText("Parent is splitting the work"));
    assert.equal(await feed.getByText("Research found two endpoints").count(), 0, "a child's events sit under the child, not in the parent's feed");
    // the approval card says when Studio refuses the request
    await see(page.getByText(/Expires at .* \(in about 12 min\)\. If no one answers by then, Studio refuses it/));
    await shot("b4-subagents-run");

    await page.goto(`${base}/#/work/${task.id}/run?pkg=${second.metadata.id}&ex=EX-B4-NONE`);
    await see(page.getByText("This agent does not report its subagents."));
    assert.equal(await page.getByRole("list", { name: "Subagents" }).count(), 0, "no empty tree");

    // Review keeps the same grouping
    await page.goto(`${base}/#/work/${task.id}/review?ex=EX-B4-TREE`);
    const reviewTree = page.getByRole("list", { name: "Subagents" });
    await see(reviewTree);
    assert.equal(await reviewTree.getByRole("listitem").count(), 2);
    await see(page.getByRole("listitem", { name: "Subagent Review the change" }).locator(".badge", { hasText: "Stopped with the attempt" }));
    await shot("b4-subagents-review");

    studio.store.mutate(s => {
      for (const id of ["EX-B4-TREE", "EX-B4-NONE"]) { s.executions[id].state = "Cancelled"; s.executions[id].endedAt = iso(0); }
      s.initiatives[task.id].status = "cancelled";
    });
  });

  // a second task left at the plan stage, so the primary button is on screen for the layout checks
  const second = await (await fetch(`${base}/api/initiatives`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Second task with a rather long title to make sure it wraps instead of overflowing", objective: "Another change", repositoryIds: ini.repositoryIds, workflow: "demo", checks: {} }) })).json() as any;
  await fetch(`${base}/api/initiatives/${second.id}/plan`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });

  await t.test("pages fit at common widths in both themes with the primary action fully visible", async () => {
    const pages = [["work", "Make a plan"], [`work/${second.id}`, "Approve and start"], [`work/${ini.id}/review`, ""], [`work/${ini.id}/run`, ""], [`work/${multi.id}/plan`, ""], ["settings", ""], ["settings/projects?project=side", ""], ["settings/agents", ""], [`work/${ini.id}/deliver`, ""], ["runners", ""], ["environments", ""],
      // wave2-B5: the pinned runner and the eligibility words in Settings
      [`runners?runner=${B5}`, ""], ["settings/environments", ""]] as const;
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

// wave2-B1 (GitHub Phase 3, Calm Slice 4): CI and reviews on a delivered draft, from fixture webhooks, in the browser
test("a delivered draft's GitHub timeline, its failing CI in attention, and the binding's permissions and required checks", { timeout: 240_000 }, async t => {
  const { checkCounts } = await import("../apps/studio-web/src/views/CiTimeline.tsx");
  const counts = { passed: 2, failed: 1, failing: ["test"], pending: 0, waiting: 1, waitingOn: ["Deploy preview"], other: 0, requested: [] } as any;
  assert.equal(checkCounts(counts), "2 passed, 1 failed (test), 1 waiting (Deploy preview)");
  assert.equal(checkCounts({ ...counts, passed: 0, failed: 0, waiting: 0 }), "No checks reported for this commit yet");

  const playwright = loadPlaywright();
  if (!playwright) return t.skip("Playwright is not installed here");
  let browser: any;
  try { browser = await playwright.chromium.launch(); }
  catch (e: any) { return t.skip(`Chromium could not start here: ${String(e.message).split("\n")[0]}`); }
  const out = mkdtempSync(join(tmpdir(), "devstudio-web-ci-"));
  t.after(async () => { await browser.close(); rmSync(out, { recursive: true, force: true }); });
  await build({ configFile: join(root, "apps/studio-web/vite.config.ts"), logLevel: "silent", build: { outDir: out, emptyOutDir: true } });

  const { connectedStudio, deliveredDraft } = await import("./github-fixture.ts");
  const { fx, p, connection } = await connectedStudio(join(DATA, "ui-ci"));
  const { initiative, binding, head, branch, number } = await deliveredDraft(p, connection.id, "Show CI on the draft");
  fx.ci.rules.set("101:main", [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "test" }] } }]);
  for (const [event, payload] of [
    ["pull_request", await fx.pullPayload(number, "opened")],
    ["check_run", fx.checkRun(101, { head_sha: head, name: "test", conclusion: "failure", branch, output: { title: "1 failing", summary: "expected 2, got 3" } })],
    ["check_run", fx.checkRun(101, { head_sha: head, name: "lint", conclusion: "success", branch })],
    ["pull_request_review", await fx.pullPayload(number, "submitted", fx.review(101, number, { user: "reviewer-b", state: "APPROVED", commit_id: head }))],
  ] as const) p.githubCi.receive(fx.webhook(event, payload));
  await p.githubCi.drain();

  const app = Fastify({ forceCloseConnections: true });
  await registerRoutes(app, p);
  await app.register(fastifyStatic, { root: out, prefix: "/" });
  app.setNotFoundHandler((req, reply) => req.url.startsWith("/api") ? reply.code(404).send({ error: "not found" }) : reply.sendFile("index.html"));
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "dark" })).newPage();
  const problems: string[] = [];
  page.on("pageerror", (e: Error) => problems.push(e.message));
  const see = (locator: any, timeout = 15_000) => locator.waitFor({ state: "visible", timeout });

  // attention: a finished task still needs a person while its draft's CI fails, and the item opens the Deliver tab
  await page.goto(base);
  const item = page.getByRole("link", { name: /CI is failing on the draft pull request for acme\/widgets: test/ });
  await see(item);
  await item.click();
  await page.waitForURL(new RegExp(`#/work/${initiative.id}/deliver`));

  // Deliver: the timeline per repository
  const timeline = page.getByLabel("GitHub timeline for acme/widgets");
  await see(timeline);
  for (const words of [/^Pushed/, /^Draft opened as #1 against/, "Checks: 1 passed, 1 failed (test)", "Reviews: approved by reviewer-b"]) await see(timeline.getByText(words).first());
  await see(timeline.getByText("Checks failing", { exact: true }));
  await timeline.getByText("Check details (2)").click();
  await see(timeline.getByText("1 failing: expected 2, got 3"));
  await page.getByRole("button", { name: "Check GitHub now" }).click();
  await see(timeline.getByText("Required by main's rules: test"));
  await see(timeline.getByText(/checked/).first());

  // the head moves on GitHub: the old failure becomes history and the attention item goes away
  const moved = await fx.commitOnGitHub(101, branch, "fix.txt", "fixed");
  fx.touchPull(number);
  p.githubCi.receive(fx.webhook("pull_request", await fx.pullPayload(number, "synchronize")));
  p.githubCi.receive(fx.webhook("check_run", fx.checkRun(101, { head_sha: moved, name: "test", conclusion: "success", branch })));
  await p.githubCi.drain();
  await see(timeline.getByText(/^The branch moved to/), 20_000);
  await see(timeline.getByText("Checks passed", { exact: true }));
  await see(timeline.getByText("Earlier commits on this draft (1)"));

  // repository detail: what the binding grants and the branch's required checks
  await page.goto(`${base}/#/settings/projects?id=${binding.repositoryId}`);
  await page.getByText("GitHub permissions and required checks").click();
  await see(page.getByText("Seeing CI").first());
  await see(page.getByText(/^Required checks on/));
  assert.match(await page.getByText(/^Required checks on/).innerText(), /main: test/);

  // Connections: event health beside the connection
  await page.goto(`${base}/#/settings/connections`);
  await see(page.getByText(/events? received, last/));
  await see(page.getByText("Polling only when asked"));
  assert.deepEqual(problems, [], "the browser reported no script errors");
});

// wave3-B1 (GitHub Phase 5, Calm Slice 5): the ready panel on Deliver, in both themes: a blocked requirement, a stale head, a
// moved base that leaves an authorization unused, and a merge by an approver
test("the ready panel shows each requirement, blocks merging until GitHub's are met, says what changed, and merges once", { timeout: 300_000 }, async t => {
  const { mergeHeadline } = await import("../apps/studio-web/src/views/MergePanel.tsx");
  const unread = { deliveryId: "D", repository: "acme/widgets", number: 1, supported: true, pullState: "open", draft: false, permissions: { merge: true, readyForReview: true } } as any;
  assert.equal(mergeHeadline(unread).badge, "Not checked yet");
  assert.equal(mergeHeadline({ ...unread, merge: { state: "queued", queue: { position: 2 } } }).text, "In the merge queue at position 2. GitHub merges it once the merge group's checks pass.");
  assert.equal(mergeHeadline({ ...unread, merge: { state: "requested" } }).badge, "Submitted", "submitted, queued and merged are told apart");

  const playwright = loadPlaywright();
  if (!playwright) return t.skip("Playwright is not installed here");
  let browser: any;
  try { browser = await playwright.chromium.launch(); }
  catch (e: any) { return t.skip(`Chromium could not start here: ${String(e.message).split("\n")[0]}`); }
  const out = mkdtempSync(join(tmpdir(), "devstudio-web-merge-"));
  t.after(async () => { await browser.close(); rmSync(out, { recursive: true, force: true }); });
  await build({ configFile: join(root, "apps/studio-web/vite.config.ts"), logLevel: "silent", build: { outDir: out, emptyOutDir: true } });

  const { connectedStudio, deliveredDraft, PRODUCER_IDS } = await import("./github-fixture.ts");
  const { fx, p, connection } = await connectedStudio(join(DATA, "ui-merge"));
  const { initiative, head, branch, number } = await deliveredDraft(p, connection.id, "Merge from Deliver");
  fx.ci.rules.set("101:main", [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "test", integration_id: PRODUCER_IDS["github-actions"] }] } },
    { type: "pull_request", parameters: { required_approving_review_count: 1 } }]);
  fx.checkRun(101, { head_sha: head, name: "test", conclusion: "success", branch });

  const app = Fastify({ forceCloseConnections: true });
  await registerRoutes(app, p);
  await app.register(fastifyStatic, { root: out, prefix: "/" });
  app.setNotFoundHandler((req, reply) => req.url.startsWith("/api") ? reply.code(404).send({ error: "not found" }) : reply.sendFile("index.html"));
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "dark" })).newPage();
  const problems: string[] = [];
  page.on("pageerror", (e: Error) => problems.push(e.message));
  const see = (locator: any, timeout = 15_000) => locator.waitFor({ state: "visible", timeout });
  const shots = process.env.DEVSTUDIO_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });

  await page.goto(`${base}/#/work/${initiative.id}/deliver`);
  const panel = page.getByLabel(`Merge acme/widgets #${number}`);
  await see(panel);
  await see(panel.getByText("Not checked yet", { exact: true }));
  const mergeButton = panel.getByRole("button", { name: "Merge", exact: true });
  assert.equal(await mergeButton.isDisabled(), true, "nothing can merge before Studio reads GitHub");

  // a draft: marking it ready is its own action; the review the rules require is still outstanding, so Merge stays off
  await panel.getByRole("button", { name: "Recheck" }).click();
  await see(panel.getByText("Ready for review, not a draft"));
  await panel.getByRole("button", { name: "Mark ready for review" }).click();
  await panel.getByRole("button", { name: "Mark ready for review" }).waitFor({ state: "detached", timeout: 15_000 });
  await see(panel.getByText("Not ready", { exact: true }));
  const review = panel.getByRole("listitem").filter({ hasText: "1 approving review on this commit" });
  await see(review);
  assert.match(await review.textContent(), /outstanding/);
  assert.equal(await mergeButton.isDisabled(), true, "a blocked requirement keeps Merge off");
  for (const words of ["Reviewed head", "Target", "Method"]) await see(panel.getByText(words, { exact: true }));
  await see(panel.getByLabel("Merge method"));

  // both themes, at two widths: the panel reads and nothing overflows
  const fits = async (label: string) => {
    for (const theme of THEMES) for (const width of [1024, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((th: string) => { document.documentElement.dataset.theme = th; }, theme);
      await see(panel);
      const m = await page.evaluate(() => {
        const main = document.querySelector(".main") as HTMLElement;
        const bad = document.querySelector(".warnbox, .check-bad") as HTMLElement | null;
        return { page: document.documentElement.scrollWidth - window.innerWidth, main: main.scrollWidth - main.clientWidth,
          color: bad ? getComputedStyle(bad).color : "", background: getComputedStyle(document.body).backgroundColor };
      });
      const where = `${label} at ${width}px (${theme})`;
      assert.ok(m.page <= 0 && m.main <= 0, `the merge panel overflows: ${where}`);
      assert.ok(m.color && m.color !== m.background, `an outstanding requirement is visible: ${where}`);
      if (shots) await page.screenshot({ path: join(shots, `merge-${label}-${theme}-${width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  };
  await fits("blocked");

  // a reviewer approves, then someone pushes: the webhook makes the panel say what changed, and Merge waits for Recheck
  fx.review(101, number, { user: "reviewer-b", state: "APPROVED", commit_id: head });
  await panel.getByRole("button", { name: "Recheck" }).click();
  await see(panel.getByText("Ready", { exact: true }));
  const enabled = () => page.waitForFunction(() => [...document.querySelectorAll("button")].some(b => b.textContent === "Merge" && !b.hasAttribute("disabled")), undefined, { timeout: 15_000 });
  await enabled();
  const moved = await fx.commitOnGitHub(101, branch, "late.txt", "pushed after review");
  fx.checkRun(101, { head_sha: moved, name: "test", conclusion: "success", branch });
  fx.clock.now += 1000;
  fx.review(101, number, { user: "reviewer-b", state: "APPROVED", commit_id: moved });
  fx.touchPull(number);
  p.githubCi.receive(fx.webhook("pull_request", await fx.pullPayload(number, "synchronize")));
  await p.githubCi.drain();
  await see(panel.getByText(new RegExp(`The head moved from ${head.slice(0, 8)} to ${moved.slice(0, 8)}`)), 20_000);
  await see(panel.getByText("Out of date", { exact: true }));
  assert.equal(await mergeButton.isDisabled(), true, "a stale head keeps Merge off until Recheck");
  await fits("stale");
  await panel.getByRole("button", { name: "Recheck" }).click();
  await see(panel.getByText("Ready", { exact: true }));
  await see(panel.getByText(moved.slice(0, 10), { exact: false }).first());
  await enabled();

  // the base moves after the approver looked: Merge sends nothing, and the panel says why, with GitHub's new facts
  const mainNow = await fx.commitOnGitHub(101, "main", "other.txt", "someone else's change");
  await mergeButton.click();
  await see(panel.getByText(/was not sent, because GitHub changed/));
  await see(panel.getByText(new RegExp(`main moved from \\w+ to ${mainNow.slice(0, 8)}`)).first());
  assert.equal(fx.merges.length, 0);

  // with the new facts in front of them, the approver merges; GitHub's merge commit is shown
  await enabled();
  await mergeButton.click();
  await see(panel.getByText("Merged", { exact: true }), 20_000);
  const pull = fx.pulls.find(x => x.number === number)!;
  await see(panel.getByText(new RegExp(`^Merged as ${pull.mergeCommitSha!.slice(0, 8)}`)));
  assert.deepEqual(fx.merges.map(x => x.sha), [moved]);
  assert.equal(await panel.getByRole("button", { name: "Merge", exact: true }).count(), 0, "nothing more to send");
  assert.deepEqual(problems, [], "the browser reported no script errors");
});

test("Credentials selects and tests a login or saved key independently for each runner", { timeout: 90_000 }, async t => {
  const playwright = loadPlaywright();
  if (!playwright) return t.skip("Playwright is not installed here");
  let browser: any;
  try { browser = await playwright.chromium.launch(); } catch { return t.skip("Chromium unavailable"); }
  const rootDir = mkdtempSync(join(tmpdir(), "devstudio-credential-ui-"));
  t.after(async () => { await browser.close(); rmSync(rootDir, { recursive: true, force: true }); });
  const out = join(rootDir, "web");
  await build({ configFile: join(root, "apps/studio-web/vite.config.ts"), logLevel: "silent", build: { outDir: out } });
  const key = "synthetic-ui-key-for-provider-test";
  const studio = await createPlatform({ dataDir: join(rootDir, "data"), secretsKeyFile: join(rootDir, "key"),
    modelFetcher: async (_url, options) => {
      assert.equal(new Headers(options?.headers).get("authorization"), "Bearer " + key);
      return Response.json({ data: [{ id: "test-model" }] });
    } });
  studio.store.mutate(s => {
    s.runners.builder = { ...studio.local, runnerId: "builder", poolId: "daemon", runtimes: ["docker"], status: "offline" };
  });
  const app = Fastify({ forceCloseConnections: true });
  await registerRoutes(app, studio, true);
  await app.register(fastifyStatic, { root: out });
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(async () => { studio.stopHeartbeat(); await app.close(); });
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  page.setDefaultTimeout(8000);
  const problems: string[] = [];
  page.on("pageerror", (e: Error) => problems.push(e.message));
  await page.route("**/api/runner-credentials/sign-in", (route: any) => route.fulfill({ json: { opened: true } }));
  await page.goto(base + "/#/settings/credentials");
  const codex = page.getByRole("region", { name: "Codex credentials" });
  const target = page.getByLabel("Codex credential", { exact: true });
  const runner = page.getByLabel("Runner", { exact: true });
  await codex.getByRole("button", { name: "Sign in" }).click();
  await codex.getByText(/Finish in the terminal/).waitFor();
  assert.equal(await target.inputValue(), "login");
  await codex.getByRole("button", { name: "Undo" }).click();
  await page.getByLabel("Connection name").fill("Development");
  await page.getByLabel("Provider", { exact: true }).selectOption("openai");
  await page.getByLabel("Provider key").fill(key);
  await page.getByRole("button", { name: "Save connection" }).click();
  await page.getByRole("button", { name: "Test access" }).click();
  await page.getByText("Works", { exact: true }).waitFor();
  await target.selectOption({ label: "Development · OpenAI" });
  const ref = await target.inputValue();
  assert.match(ref, /^connection:mc-/);
  await codex.getByRole("button", { name: "Save", exact: true }).click();
  await codex.getByText("Saved for future attempts.").waitFor();
  await page.reload();
  await target.waitFor();
  assert.equal(await target.inputValue(), ref);
  assert.ok(!(await page.locator("body").innerText()).includes(key));
  if (process.env.DEVSTUDIO_SHOTS) {
    mkdirSync(process.env.DEVSTUDIO_SHOTS, { recursive: true });
    await page.screenshot({ path: join(process.env.DEVSTUDIO_SHOTS, "credentials.png") });
  }
  await page.getByText("codex on " + studio.local.runnerId, { exact: true }).waitFor();
  await runner.selectOption("builder");
  assert.equal(await target.inputValue(), "auto");
  assert.equal(await codex.getByRole("button", { name: "Sign in" }).count(), 0);
  assert.equal(await target.locator("option[value^='connection:']").count(), 0);
  assert.ok(await codex.getByRole("button", { name: "Test" }).isDisabled());
  await target.selectOption("env:CODEX_API_KEY");
  await codex.getByRole("button", { name: "Save", exact: true }).click();
  await codex.getByText("Saved for future attempts.").waitFor();
  await runner.selectOption(studio.local.runnerId);
  assert.equal(await target.inputValue(), ref);
  for (const width of [1024, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.locator(".main").evaluate((e: HTMLElement) => e.scrollWidth <= e.clientWidth + 1), true);
  }
  assert.deepEqual(problems, []);
});

test("Settings opens both API references and Swagger runs only controller requests", { timeout: 90_000 }, async t => {
  const playwright = loadPlaywright();
  if (!playwright) return t.skip("Playwright is not installed here");
  if (!existsSync(join(root, "apps/studio-web/dist/api-docs/index.html")) || !existsSync(join(root, "apps/studio-web/dist/index.html"))) {
    return t.skip("Run npm run build:web to test the packaged documentation");
  }
  let browser: any;
  try { browser = await playwright.chromium.launch(); } catch { return t.skip("Chromium unavailable"); }
  t.after(() => browser.close());
  const { startController } = await import("../apps/control-plane/src/controller.ts");
  const session = await startController({ host: "127.0.0.1", port: 0, dataDir: join(DATA, "api-browser") });
  t.after(() => session.shutdown?.());
  const context = await browser.newContext();
  const outside: string[] = [];
  await context.route(/^https?:/, (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin === session.origin) return route.continue();
    outside.push(url.origin);
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(session.origin + "/#/settings");
  const opened = page.waitForEvent("popup");
  await page.getByRole("link", { name: /API documentation/ }).click();
  const docs = await opened;
  docs.setDefaultTimeout(10000);
  const errors: string[] = [];
  docs.on("pageerror", (e: Error) => errors.push(e.message));
  const home = session.origin + "/api-docs/";
  await docs.getByRole("heading", { name: "API documentation" }).waitFor();
  if (process.env.DEVSTUDIO_SHOTS) {
    mkdirSync(process.env.DEVSTUDIO_SHOTS, { recursive: true });
    await docs.screenshot({ path: join(process.env.DEVSTUDIO_SHOTS, "api-docs.png"), fullPage: true });
  }
  for (const [i, label, endpoint] of [
    [0, "Read controller readiness and backend capabilities", "/api/startup"],
    [1, "Check that the private proxy is listening", "/healthz"],
  ] as const) {
    await docs.goto(home);
    await docs.getByRole("link", { name: "Read reference" }).nth(i).click();
    if (i === 0) await docs.getByText("Controller", { exact: true }).click();
    await docs.getByText(label, { exact: true }).first().click();
    await docs.getByText(endpoint, { exact: true }).first().waitFor();
    await docs.goto(home);
    await docs.getByRole("link", { name: "Open Swagger UI" }).nth(i).click();
    if (i === 0) await docs.getByPlaceholder("Filter by tag").fill(endpoint);
    await docs.locator(".opblock-summary-control").filter({ hasText: endpoint }).first().click();
    const action = docs.getByRole("button", { name: "Try it out", exact: true });
    if (i === 0) {
      await action.click();
      const response = docs.waitForResponse(session.origin + endpoint);
      await docs.getByRole("button", { name: "Execute", exact: true }).click();
      assert.equal((await response).status(), 200);
      await docs.locator(".live-responses-table").getByText("200", { exact: true }).waitFor();
    } else {
      assert.equal(await action.count(), 0);
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(outside, []);
});
