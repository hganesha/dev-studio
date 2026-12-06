import { preflightChoice } from "../apps/control-plane/src/harness-integrations.ts";
import { DATA } from "./helpers.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { piAcpAdapter, probePiAcp } from "../adapters/harness-acp/bridges.ts";
import { createHarnessRegistry, resolveHarnessAdapter, selectIntegration } from "../adapters/harness-common/registry.ts";
import type { ExecutionPlan, RuntimeHandle, SkillEvidence } from "../packages/contracts/index.ts";
import { ComponentRegistry } from "../packages/environment-factory/component-registry.ts";
import { approvedPlanDigest } from "../packages/planning-engine/supervisor.ts";
import { BRIEF_SAMPLES } from "../packages/prompts/samples.ts";
import { BridgeSkillCommands } from "../adapters/harness-acp/skill-commands.ts";
import { discoveryPath } from "../packages/skills/discovery.ts";
import { compileToolManifest, toolGrant } from "../packages/studio-tools/registry.ts";

const probes = { "pi.cli": { ok: true, at: "now", version: "0.82.1" }, "pi.acp": { ok: true, at: "now", version: "0.0.35" } };
const settings = { integration: "auto", protocol: "acp" } as const;
const runtime: RuntimeHandle = { runtimeId: "native", runtime: "native", workspacePath: DATA, env: {} };

test("Pi stays on CLI in auto and requires a successful bridge handshake for explicit ACP", async () => {
  const registry = new ComponentRegistry();
  const component = registry.get("harness.pi")!;
  assert.equal(selectIntegration("pi", component.spec.harnessSettings, probes, "context", {}).integration.id, "pi.cli");
  assert.equal(selectIntegration("pi", { ...settings, protocol: "auto" }, probes, "context", {}).integration.id, "pi.cli");
  assert.throws(() => selectIntegration("pi", { integration: "pi.acp", protocol: "cli" }, probes, "context", {}), /not verified/);
  assert.equal(selectIntegration("pi", settings, { "pi.cli": probes["pi.cli"] }, "context", {}).available, false);
  const selection = selectIntegration("pi", settings, probes, "context", {});
  assert.equal(selection.available, true);
  const [preview] = preflightChoice("pi", settings, [{ runnerId: "pi-runner", integrationProbes: probes } as import("../packages/contracts/index.ts").RunnerRegistration]);
  assert.equal(preview.integration, "pi.acp");
  assert.equal(preview.available, true);
  assert.equal(selection.descriptor.requirement, "required");
  assert.equal(selection.descriptor.expectedVersion, probes["pi.acp"].version);
  const adapter = resolveHarnessAdapter(createHarnessRegistry(), "pi", selection.descriptor.integrationId);
  const launch = await adapter.prepare(BRIEF_SAMPLES.feature, runtime);
  assert.equal(launch.command, "pi-acp");
  assert.equal(launch.keepStdinOpen, true);
  assert.deepEqual(launch.args, []);
  const recipe = registry.recipeFor(component, probes["pi.cli"].version).docker!.run.join(" ");
  assert.match(recipe, /node@22\.19\.0 @earendil-works\/pi-coding-agent@0\.82\.1 pi-acp@0\.0\.35/);
  assert.match(recipe, /node_modules\/node\/bin\/node .*pi-acp\/dist\/index\.js/);
});

test("Pi refuses a different bridge pin and exposes the known parity gaps", { skip: process.platform === "win32" }, async t => {
  const bin = join(DATA, "bin");
  mkdirSync(bin);
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = bin + delimiter + path;
  const result = { protocolVersion: 1, agentInfo: { name: "pi-acp", version: "0.0.34" } };
  writeFileSync(join(bin, "pi-acp"), "#!/bin/sh\nread -r input\necho '" + JSON.stringify({ jsonrpc: "2.0", id: 1, result }) + "'\n", { mode: 0o700 });
  const probe = await probePiAcp();
  assert.equal(probe.ok, false);
  assert.match(probe.detail, /pi-acp@0\.0\.35/);
  const caps = await piAcpAdapter().discover();
  assert.equal(caps.integration.active, null);
  const gaps = caps.limitations?.join(" ") ?? "";
  for (const gap of [/approval/, /MCP/, /skill:name/, /model/, /Subagent/i]) assert.match(gaps, gap);
});

test("Pi ACP refuses required Studio tools and omits optional ones on every placement", () => {
  const wp = structuredClone(BRIEF_SAMPLES.feature.workPackage);
  const plan: ExecutionPlan = { id: "plan", approved: true, initiativeId: "task", revision: 1, createdAt: "", conflicts: [], planner: "test",
    solutionDesign: { components: [], contracts: [], decisions: [], summary: "" }, packages: [wp] };
  for (const required of [true, false]) {
    wp.spec.toolGrants = [{ ...toolGrant("package.get_spec"), required }];
    plan.approvedDigest = approvedPlanDigest(plan);
    for (const [runtime, relay] of [["native", undefined], ["docker", "docker"], ["remote", "runner"]] as const) {
      const manifest = compileToolManifest(plan, wp.metadata.id, "attempt", "pi.acp", runtime, relay);
      assert.deepEqual(manifest.tools, []);
      if (required) assert.match(manifest.blockedReasons.join(" "), /cannot attach to pi\.acp/);
      else assert.deepEqual(manifest.blockedReasons, []);
    }
  }
});

test("a Pi /skill:name without source metadata cannot authorize the staged skill", () => {
  const path = discoveryPath("pi.acp", "review");
  assert.equal(path, ".agents/skills/review");
  const evidence: SkillEvidence = {
    skillId: "review", version: "1", digest: "locked", bundleDigest: "approved", bindingPolicy: "native-required", integrationId: "pi.acp",
    resolution: { route: "native", candidates: [] }, staged: { state: "staged", path, detail: "fixture" },
    advertised: { state: "not-observable", detail: "" }, invocation: { requested: false, observed: "not-observable", detail: "" },
    verified: { state: "not-run", detail: "" },
  };
  const commands = new BridgeSkillCommands([evidence], "/workspace", () => true, () => {});
  commands.update([{ name: "skill:review", description: "review" }]);
  assert.equal(evidence.advertised.state, "not-advertised");
  assert.match(evidence.advertised.detail, /omit the source path/);
  assert.throws(() => commands.firstPrompt("Run review"), /skill binding blocked/);
  assert.equal(evidence.invocation.requested, false);
});
