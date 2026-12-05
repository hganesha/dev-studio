// Qualify a real coding CLI independently of the model planner. Only bounded metadata reaches stdout.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkedGit } from "../packages/common/fsutil.ts";

const { values } = parseArgs({ options: { harness: { type: "string" }, model: { type: "string" }, "timeout-min": { type: "string", default: "5" } } });
const harness = values.harness as "claude" | "pi" | "codex" | "opencode";
const minutes = Number(values["timeout-min"]);
if (!["claude", "pi", "codex", "opencode"].includes(harness) || !(minutes > 0 && minutes <= 30)) {
  throw Error("usage: npm run harness-check -- --harness codex|claude|pi|opencode [--model provider/model] [--timeout-min 5]");
}
if (process.platform === "win32") throw Error("Run this check inside the selected WSL2 distribution.");
const root = mkdtempSync(join(tmpdir(), "devstudio-qualification-"));
process.env.DEVSTUDIO_DATA = join(root, "studio");
process.env.DEVSTUDIO_PLANNER_HARNESS = "off";
if (harness === "opencode" && values.model) process.env.DEVSTUDIO_OPENCODE_MODEL = values.model;
try {
  const { createPlatform } = await import("../apps/control-plane/src/platform.ts");
  const studio = await createPlatform({ dataDir: process.env.DEVSTUDIO_DATA });
  const installed = studio.local.installedComponents.find(c => c.componentId === "harness." + harness);
  if (!installed) throw Error(harness + " executable unavailable on native " + process.platform + "/" + process.arch);
  const source = join(root, "source");
  mkdirSync(source);
  await checkedGit(source, "init", "-q", "-b", "main");
  const original = "exports.total = (a, b) => a - b;\n";
  writeFileSync(join(source, "money.js"), original);
  writeFileSync(join(source, "test.cjs"), "const { total } = require('./money.js'); if (total(4, 3) !== 7) throw Error('wrong-total');\n");
  await checkedGit(source, "add", "-A");
  await checkedGit(source, "-c", "user.name=Dev Studio", "-c", "user.email=local@example.invalid", "commit", "-qm", "baseline");
  const repo = await studio.registerRepository(source);
  const initiative = await studio.createInitiative("Fix total", "Repair the addition bug in money.js using your editing tool. Leave test.cjs as supplied.", [repo.id], "fix",
    { probe: "node test.cjs", expectedFailure: "wrong-total", test: "node test.cjs" });
  const plan = await studio.planInitiative(initiative.id);
  const work = plan.packages[0];
  work.spec.execution.maxAttempts = 1;
  work.spec.scope.writable = ["money.js"];
  if (values.model && harness !== "opencode") work.spec.execution.model = values.model;
  studio.approvePlan(plan.id);
  const run = await studio.engine.dispatch(plan.id, work.metadata.id, { harness, runnerId: studio.local.runnerId, network: "approved-registry" });
  const terminal = ["Succeeded", "Failed", "Cancelled", "Interrupted"];
  const deadline = Date.now() + minutes * 60_000;
  while (!terminal.includes(run.state) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 300));
  if (!terminal.includes(run.state)) {
    await studio.engine.cancel(run.executionId);
    const draining = Date.now() + 30_000;
    while (!terminal.includes(run.state) && Date.now() < draining) await new Promise(resolve => setTimeout(resolve, 100));
    if (!terminal.includes(run.state)) throw Error(harness + " did not stop after cancellation");
  }
  const env = studio.store.state.environments[run.environmentId ?? ""];
  const evidence = run.evidenceRef && studio.artifacts.getJson<any>(run.evidenceRef);
  const regression = evidence?.workflowEvidence && studio.artifacts.getJson<any>(evidence.workflowEvidence.uri);
  const tools = studio.ledger.query({ executionId: run.executionId, limit: 0 }).filter(e => /^agent\.tool\.(started|completed)$/.test(e.eventType)).length;
  const checks = { native: env?.compiled.physicalPlan?.runtime === "native", succeeded: run.state === "Succeeded", toolObserved: tools > 0,
    changedOnlyMoney: evidence?.changedFiles?.length === 1 && evidence.changedFiles[0] === "money.js",
    regressionVerified: regression?.verifier === "regression@1" && regression.baseline.code !== 0 && regression.candidate.code === 0,
    sourcePreserved: readFileSync(join(source, "money.js"), "utf8") === original };
  const preflight = env?.readiness.filter(c => c.probe === harness + ".authentication" || c.probe === harness + ".executable");
  console.log(JSON.stringify({ harness, os: process.platform, runtime: env?.compiled.physicalPlan?.runtime, arch: process.arch, integration: run.integration?.id,
    state: run.state, preflight, failedProbes: env?.readiness.filter(c => !c.ok && !c.unsupported).map(c => c.probe), toolEvents: tools, checks }));
  process.exitCode = Object.values(checks).every(Boolean) ? 0 : 1;
} finally { rmSync(root, { recursive: true, force: true }); }
