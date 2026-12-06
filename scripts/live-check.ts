/**
 * Live check of the multi-repository planner and runner with a REAL coding agent (nothing is faked).
 *
 *   npm run live-check -- --harness claude            # plan only (fast, read-only)
 *   npm run live-check -- --harness opencode --protocol acp --run  # native execution-only qualification
 *   npm run live-check -- --harness pi --run          # also let that agent execute the shared step
 *   npm run live-check -- --harness codex --run --keep
 *   npm run live-check -- --harness claude --prompt-variant terse   # plan (and --run) with a named prompt variant
 *
 * What it does, in a throwaway data directory and throwaway repositories (your own repositories are never touched):
 *   1. Plans a feature that spans a service and its client: expects ordered steps, one per repository, linked by a dependency.
 *   2. Plans an atomic rename that cannot be split: expects ONE step over both repositories, with scope and check per directory.
 *   3. With --run: runs that shared step with the chosen agent: expects success, scope respected, and one change per repository.
 *
 * `--harness` pins the planner (DEVSTUDIO_PLANNER_HARNESS) and, with --run, the agent. The harness has to be installed and
 * signed in on this machine; the script says so and stops if it is not. Exit code 0 means every check passed.
 *
 * `--prompt-variant <name>` compares wording without the Studio: it copies the prompt overlay (prompts.json) from your
 * Studio data directory (DEVSTUDIO_DATA, or .devstudio-data; `--prompts-from <dir>` picks another) into the throwaway one,
 * then plans with that variant of the planning prompt and, with --run, starts the step with that variant of the task brief.
 * Either prompt may lack the variant; at least one must have it. The plan and the run record the revision they used.
 */
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { harness: { type: "string" }, protocol: { type: "string" }, runtime: { type: "string" }, run: { type: "boolean", default: false }, keep: { type: "boolean", default: false }, "timeout-min": { type: "string", default: "10" },
  "prompt-variant": { type: "string" }, "prompts-from": { type: "string" } } });
const harness = values.harness as "claude" | "pi" | "codex" | "opencode" | undefined;
if (!harness || !["claude", "pi", "codex", "opencode"].includes(harness)) { console.error("usage: npm run live-check -- --harness <claude|pi|codex|opencode> [--protocol cli|acp|auto] [--runtime native|docker] [--run] [--keep] [--timeout-min N] [--prompt-variant name [--prompts-from dataDir]]"); process.exit(2); }

const protocol = values.protocol;
if (protocol) {
  if (!["cli", "acp", "auto"].includes(protocol)) throw Error("protocol must be cli, acp or auto");
  process.env.DEVSTUDIO_HARNESS_PROTOCOL = harness + ":" + protocol;
}
if (harness === "claude" && protocol === "acp") {
  const { checkClaudeAcp } = await import("./claude-acp-check.ts");
  await checkClaudeAcp(values.runtime ?? "native", values.run, Number(values["timeout-min"]));
  process.exit(0);
}
if (values.runtime) throw Error("--runtime is only supported for Claude ACP qualification");
if (harness === "opencode") {
  // OpenCode runs coding packages. The model planner deliberately has no OpenCode adapter.
  const { createHarnessRegistry, selectIntegration } = await import("../adapters/harness-common/registry.ts");
  const { probeHarnessIntegrations } = await import("../packages/runner-transport/integration-probes.ts");
  const probes = await probeHarnessIntegrations(createHarnessRegistry(), harness);
  const selected = selectIntegration(harness, undefined, probes, "live-check");
  if (!selected.available) throw Error(selected.integration.reason);
  console.log(`PASS  ${selected.integration.id} preflight · ${selected.integration.binaryVersion}`);
  if (values.run) {
    const check = spawnSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "harness-execution-check.ts"),
      "--harness", harness, "--timeout-min", values["timeout-min"]!], { stdio: "inherit" });
    process.exit(check.status ?? 1);
  }
  process.exit(0);
}

// the prompt overlay with the named variant comes from the Studio's own data directory, read before it is replaced below
const variant = values["prompt-variant"]?.trim() || undefined;
const overlay = resolve(values["prompts-from"] ?? process.env.DEVSTUDIO_DATA ?? join(import.meta.dirname, "..", ".devstudio-data"), "prompts.json");
const variants = (id: string): Record<string, number> => existsSync(overlay) ? JSON.parse(readFileSync(overlay, "utf8")).variants?.[id] ?? {} : {};
const planningVariant = variant && variant in variants("planning.decompose") ? variant : undefined;
const briefVariant = variant && variant in variants("dispatch.task-brief") ? variant : undefined;
if (variant && !planningVariant && !briefVariant) {
  console.error(`neither the planning prompt nor the task brief has a variant named "${variant}" in ${overlay}. Name one in Settings → Prompts first.`);
  process.exit(2);
}
const data = mkdtempSync(join(tmpdir(), "devstudio-live-"));
if (variant) {
  copyFileSync(overlay, join(data, "prompts.json"));
  console.log(`prompt variant "${variant}": planning ${planningVariant ? `revision ${variants("planning.decompose")[variant]}` : "uses the active revision"}, brief ${briefVariant ? `revision ${variants("dispatch.task-brief")[variant]}` : "uses the active revision"}`);
}
process.env.DEVSTUDIO_DATA = data;
process.env.DEVSTUDIO_PLANNER_HARNESS = harness;
const { createPlatform } = await import("../apps/control-plane/src/platform.ts");
const { packageKey } = await import("../packages/persistence/store.ts");

const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };
const finish = (code: number) => { if (!values.keep) rmSync(data, { recursive: true, force: true }); else console.log(`kept: ${data}`); process.exit(code); };

const make = (name: string, files: Record<string, string>) => {
  const dir = join(data, "src", name);
  for (const [file, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), content); }
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=live", "-c", "user.email=live@devstudio.local", ...args]);
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "init");
  return dir;
};
const manifest = (name: string) => JSON.stringify({ name, type: "module", scripts: { test: "node --test" } }, null, 2);
const apiDir = make("billing-api", {
  "package.json": manifest("billing-api"),
  "src/server.js": "import http from 'node:http';\nexport function createServer() {\n  return http.createServer((req, res) => {\n    if (req.url === '/invoices') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify([{ id: 1, total: 100 }])); return; }\n    res.statusCode = 404; res.end('not found');\n  });\n}\n",
  "test/server.test.js": "import test from 'node:test'; import assert from 'node:assert/strict'; import { createServer } from '../src/server.js';\ntest('serves invoices', async () => { const s = createServer().listen(0); const { port } = s.address(); const r = await fetch(`http://127.0.0.1:${port}/invoices`); assert.equal(r.status, 200); s.close(); });\n",
});
const webDir = make("billing-web", {
  "package.json": manifest("billing-web"),
  "src/client.js": "export async function listInvoices(base) {\n  const r = await fetch(base + '/invoices');\n  return r.json();\n}\n",
  "test/client.test.js": "import test from 'node:test'; import assert from 'node:assert/strict'; import { listInvoices } from '../src/client.js';\ntest('exports a function', () => assert.equal(typeof listInvoices, 'function'));\n",
});

const studio = await createPlatform({ dataDir: data, reconcile: false });
const availability = (await studio.harnessAvailability(true))[harness] as any;
console.log(`harness ${harness}: ${availability?.available ? "installed" : "NOT installed"}${availability?.auth ? `, sign-in: ${JSON.stringify(availability.auth)}` : ""}`);
if (!availability?.available) { console.error(`\n${harness} is not available on this machine, so there is nothing to check. Install it and sign in, then run this again.`); finish(2); }

const api = await studio.registerRepository(apiDir, "billing-api", {});
const web = await studio.registerRepository(webDir, "billing-web", {});
await studio.inspectRepository(api.id); await studio.inspectRepository(web.id);
const name = (id: string) => id === api.id ? "api" : id === web.id ? "web" : id;
const describe = (w: any) => `${w.metadata.id} "${w.spec.title}" [${w.spec.repositories.map((r: any) => name(r.id) + (r.dir ? `(${r.dir})` : "")).join("+")}] writable: ${w.spec.scope.writable.join(", ")} | after: ${w.spec.dependencies.map((d: any) => d.package).join(",") || "-"}`;
const plannedBy = (plan: any) => String(plan.planner ?? "");

// 1 ── a feature across two repositories: ordered steps
{
  const ini = await studio.createInitiative("Invoice paging", "Add paging to the invoices list: the billing API accepts ?page and ?size and returns that slice, and the web client gets a listInvoices(base, page, size) that uses them. Add tests on both sides.", [api.id, web.id], "feature", undefined, undefined, undefined, undefined, true);
  const started = Date.now();
  const plan = await studio.planInitiative(ini.id, undefined, { planningVariant });
  console.log(`\nFEATURE PLAN (${Math.round((Date.now() - started) / 1000)} s, planner: ${plannedBy(plan)})`);
  for (const w of plan.packages) console.log("  " + describe(w));
  for (const d of plan.solutionDesign.decisions) console.log("  note: " + d.slice(0, 300));
  if (planningVariant) check(`feature: planned with the "${planningVariant}" variant`, plan.promptVariant === planningVariant && plan.promptRefs?.[0]?.revision === variants("planning.decompose")[planningVariant]);
  check("feature: the model planner made the plan, through the chosen agent", plannedBy(plan).startsWith("model-supervisor") && plannedBy(plan).includes(harness!), plannedBy(plan) + (plannedBy(plan).startsWith("model-supervisor") ? "" : " (it fell back to the built-in planner; see the notes above)"));
  const repos = new Set(plan.packages.flatMap((w: any) => w.spec.repositories.map((r: any) => r.id)));
  check("feature: both repositories are covered", repos.has(api.id) && repos.has(web.id));
  const consumer = plan.packages.find((w: any) => w.spec.repositories[0].id === web.id);
  const producer = plan.packages.find((w: any) => w.spec.repositories[0].id === api.id);
  check("feature: the client step waits for the service step", Boolean(consumer && producer && consumer.spec.dependencies.some((d: any) => d.package === producer.metadata.id)));
}

// 2 ── an atomic rename: one step over both repositories
const rename = await studio.createInitiative("Invoice totals", "Rename the invoice field total to amountCents in the billing API response and in the web client in one atomic change, so the contract never breaks in between. The API and the client cannot be changed or tested apart, so change them together as a single package. Update the tests on both sides.", [api.id, web.id], "feature", undefined, undefined, undefined, undefined, true);
const started = Date.now();
const plan = await studio.planInitiative(rename.id, undefined, { planningVariant });
console.log(`\nRENAME PLAN (${Math.round((Date.now() - started) / 1000)} s, planner: ${plannedBy(plan)})`);
for (const w of plan.packages) console.log("  " + describe(w) + `\n    check: ${w.spec.verifyCommand}`);
const shared = plan.packages.find((w: any) => w.spec.repositories.length > 1);
check("rename: the model planner made the plan", plannedBy(plan).startsWith("model-supervisor") && plannedBy(plan).includes(harness!), plannedBy(plan));
check("rename: one step changes both repositories together", Boolean(shared), shared ? shared.metadata.id : `${plan.packages.length} separate step(s)`);
if (shared) {
  const dirs = shared.spec.repositories.map((r: any) => r.dir);
  check("rename: scope is written per directory", shared.spec.scope.writable.length > 0 && shared.spec.scope.writable.every((g: string) => dirs.some((d: string) => g.startsWith(d + "/"))), shared.spec.scope.writable.join(", "));
  check("rename: the check runs in each directory", dirs.every((d: string) => String(shared.spec.verifyCommand).includes(`cd '${d}'`)));
}

// 3 ── let the agent actually do it
if (values.run && shared) {
  studio.approvePlan(plan.id);
  const minutes = Number(values["timeout-min"]) || 10;
  console.log(`\nRUNNING ${shared.metadata.id} with ${harness} (up to ${minutes} min)…`);
  const ex = await studio.engine.dispatch(plan.id, shared.metadata.id, { harness, network: "approved-registry", brief: studio.briefChoice(briefVariant) });
  const t0 = Date.now();
  while (Date.now() - t0 < minutes * 60_000) {
    if (["Succeeded", "Failed", "Cancelled", "Interrupted"].includes(studio.store.state.executions[ex.executionId].state)) break;
    await new Promise(r => setTimeout(r, 1000));
  }
  const done = studio.store.state.executions[ex.executionId];
  console.log(`  ${done.state} after ${Math.round((Date.now() - t0) / 1000)} s${done.error ? ": " + done.error : ""}`);
  const evidence = done.evidenceRef ? studio.artifacts.getJson<any>(done.evidenceRef) : undefined;
  if (evidence) {
    console.log("  changed: " + evidence.changedFiles.join(", "));
    for (const c of evidence.acceptanceValidation.checks) console.log(`  ${c.passed ? "ok  " : "FAIL"} ${c.name}${c.level ? " (" + c.level + ")" : ""}: ${c.detail}`);
  }
  check("run: the step succeeded", done.state === "Succeeded", done.error ?? "");
  if (briefVariant) check(`run: the brief was the "${briefVariant}" variant`, done.promptRefs?.find((r: any) => r.id === "dispatch.task-brief")?.revision === variants("dispatch.task-brief")[briefVariant]);
  check("run: the agent stayed inside its scope", Boolean(evidence?.scopeValidation.passed));
  check("run: the tests passed on a clean checkout", Boolean(evidence?.acceptanceValidation.checks.find((c: any) => c.name === "tests_pass")?.passed));
  const parts = Object.values(studio.store.state.changeSets).filter((c: any) => c.executionId === ex.executionId && c.derivedFrom) as any[];
  check("run: one change per repository", parts.some(c => c.repositoryId === api.id) && parts.some(c => c.repositoryId === web.id), parts.map(c => `${name(c.repositoryId)}: ${c.changedFiles.join(",")}`).join(" | "));
  console.log(`  package state: ${studio.store.state.packageStates[packageKey(plan.id, shared.metadata.id)]?.state}`);
  const used = studio.ledger.query({ executionId: ex.executionId }).filter((e: any) => /tool\\.started|approval/.test(e.eventType)).length;
  console.log(`  agent tool calls recorded: ${used}`);
} else if (values.run) console.log("\nSkipping the run: there is no shared step to run.");

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? "; failed: " + failed.map(f => f.name).join("; ") : ""}`);
finish(failed.length ? 1 : 0);
