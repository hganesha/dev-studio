import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openCodeAcpAdapter, probeOpenCodeAcp } from "../adapters/harness-acp/adapter.ts";
import { opencodeAdapter } from "../adapters/harness-opencode/index.ts";
import { NativeRuntimeAdapter } from "../adapters/runtime-native/index.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { discoverHarnessCommand } from "../adapters/harness-common/credentials.ts";
import type { AgentContextBundle, ExecutionRequest, PhysicalRuntimePlan, RuntimeHandle } from "../packages/contracts/index.ts";
import { checkedGit, run } from "../packages/common/fsutil.ts";
import { selectIntegration } from "../adapters/harness-common/registry.ts";

const model = "openrouter/openai/gpt-4.1-mini";
const context = { workPackage: { metadata: { id: "qualification" }, spec: { scope: { writable: ["money.js"], protected: ["test.cjs"] },
  verifyCommand: "node test.cjs", output: "change", execution: { model } } },
  renderedBrief: { text: "Use your edit tool to repair the addition bug in money.js. The test.cjs check must pass. Leave other files unchanged.", launchPrompt: "Fix money.js" } } as unknown as AgentContextBundle;

test("OpenCode CLI and ACP use the selected tier and the operator model override", async () => {
  const rt = { runtime: "native", workspacePath: "/w", env: {} } as RuntimeHandle;
  const previous = process.env.DEVSTUDIO_OPENCODE_MODEL;
  try {
    for (const override of [undefined, "other-provider/other-model"]) {
      if (override) process.env.DEVSTUDIO_OPENCODE_MODEL = override; else delete process.env.DEVSTUDIO_OPENCODE_MODEL;
      const cli = await opencodeAdapter().prepare(context, rt);
      assert.equal(cli.args[cli.args.indexOf("--model") + 1], override ?? model);
      const acp = await openCodeAcpAdapter().prepare(context, rt);
      assert.deepEqual(acp.args, ["acp", "--pure"]);
      const config = JSON.parse(acp.env.OPENCODE_CONFIG_CONTENT);
      assert.equal(config.model, override ?? model);
      assert.equal(config.permission["*"], "ask");
      assert.equal(config.permission.webfetch, "deny");
      assert.equal(acp.env.OPENCODE_DISABLE_PROJECT_CONFIG, "true");
    }
  } finally { if (previous === undefined) delete process.env.DEVSTUDIO_OPENCODE_MODEL; else process.env.DEVSTUDIO_OPENCODE_MODEL = previous; }
});

test("real OpenCode negotiates ACP v1 before model access", async t => {
  const binary = await discoverHarnessCommand("opencode", ["--version"]);
  if (binary.code) return t.skip("opencode executable unavailable");
  const probe = await probeOpenCodeAcp();
  assert.equal(probe.ok, true, probe.detail);
  assert.equal(probe.version, binary.stdout.trim());
});

test("a forced OpenCode ACP launch is unavailable without a runner handshake", () => {
  const refused = selectIntegration("opencode", { integration: "opencode.acp", protocol: "acp" }, {
    "opencode.cli": { ok: true, version: "1.19.6", at: "now", detail: "CLI installed" },
  }, "digest", {});
  assert.equal(refused.available, false);
  assert.equal(refused.descriptor.integrationId, "opencode.acp");
});

test("live OpenCode ACP edits within scope and passes independent verification", { timeout: 120_000 }, async t => {
  if (process.env.DEVSTUDIO_LIVE_OPENCODE_ACP !== "1") return t.skip("set DEVSTUDIO_LIVE_OPENCODE_ACP=1 with a provider credential for a model turn");
  const binary = await discoverHarnessCommand("opencode", ["--version"]);
  if (binary.code) return t.skip("opencode executable unavailable");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "studio-opencode-acp-")));
  const runtime = new NativeRuntimeAdapter(new ArtifactStore(join(dir, ".devstudio", "artifacts")));
  const rt = await runtime.provision({} as PhysicalRuntimePlan, dir);
  t.after(async () => { await runtime.release(rt); rmSync(dir, { recursive: true, force: true }); });
  await checkedGit(dir, "init", "-q");
  writeFileSync(join(dir, ".gitignore"), ".devstudio/\n");
  writeFileSync(join(dir, "money.js"), "exports.add = (a,b) => a - b;\n");
  writeFileSync(join(dir, "test.cjs"), "if (require('./money.js').add(4, 3) !== 7) process.exit(1);\n");
  await checkedGit(dir, "add", ".");
  await checkedGit(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", "baseline");
  assert.equal((await run(process.execPath, ["test.cjs"], { cwd: dir })).code, 1);
  await runtime.hydrate(rt, { contextBundle: context, instructionFiles: { "TASK.md": context.renderedBrief!.text } });
  const adapter = openCodeAcpAdapter();
  const preflight = await adapter.preflight({} as never, rt);
  assert.ok(preflight.ok, JSON.stringify(preflight.checks));
  const launch = await adapter.prepare(context, rt);
  const handle = await adapter.start({ execution: { agent: { harness: "opencode" } } as ExecutionRequest, launch, context, runtime: rt }, runtime);
  let started = false, editAllowed = false;
  const errors = [];
  for await (const event of adapter.events(handle)) {
    const data = event.data as Record<string, unknown> | undefined;
    if (event.type === "session.started") started = data?.integration === "opencode.acp";
    if (event.type === "interaction.resolved") editAllowed ||= data?.decision === "allow_once" && data?.rule === "allowed kind: edit";
    if (event.type === "interaction.requested") await adapter.respond(handle, String(data?.id), { kind: "approval", decision: "deny" });
    if (event.type === "error") errors.push(event.text);
  }
  assert.equal((await adapter.inspect(handle)).state, "completed", errors.join("\n"));
  assert.ok(started);
  assert.ok(editAllowed, "the real editing tool asked Studio for a one-time scope decision");
  assert.deepEqual((await adapter.collect(handle, rt)).changedFiles, ["money.js"]);
  assert.equal((await run(process.execPath, ["test.cjs"], { cwd: dir })).code, 0);
  assert.match(readFileSync(join(dir, "money.js"), "utf8"), /\+/);
});
