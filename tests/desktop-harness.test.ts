import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import os, { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { checkedGit } from "../packages/common/fsutil.ts";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import { NativeRuntimeAdapter } from "../adapters/runtime-native/index.ts";
import { piAdapter } from "../adapters/harness-pi/index.ts";
import { discoverHarnessCommand, credentialGuard, harnessHome, harnessLaunchEnv, probeCredential, runnerCredentialHome, selectCredential } from "../adapters/harness-common/credentials.ts";
import { runtimeCommand } from "../packages/verification-engine/runtime.ts";
import type { EnvironmentLease, PhysicalRuntimePlan, RuntimeHandle } from "../packages/contracts/index.ts";

const pi = { id: "pi" as const, credentialEnv: ["OPENAI_API_KEY", "OPENROUTER_API_KEY"], credentialFiles: [".pi/agent/auth.json"] };
const codex = { id: "codex" as const, credentialEnv: ["OPENAI_API_KEY", "CODEX_API_KEY"], credentialFiles: [".codex/auth.json"] };
const claude = { id: "claude" as const, credentialEnv: ["ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"], credentialFiles: [".claude/.credentials.json"] };
const opencode = { id: "opencode" as const, credentialEnv: ["OPENAI_API_KEY", "OPENROUTER_API_KEY"], credentialFiles: [".local/share/opencode/auth.json"] };
const lease = {} as EnvironmentLease;
const plan = {} as PhysicalRuntimePlan;
function login(home: string, relative: string, contents: unknown) {
  const file = join(home, relative);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(contents));
}

test("one selected input per CLI; missing, unknown, expired and other-runtime sources fail closed", t => {
  const home = mkdtempSync(join(tmpdir(), "devstudio-desktop-auth-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const docker = { runtime: "docker" } as RuntimeHandle;
  for (const cfg of [pi, opencode]) {
    login(home, cfg.credentialFiles[0], {
      chosen: { type: "api", key: "keep-only-this", unrelated: "omit-field" },
      other: { type: "oauth", access: "other-access", expires: Date.now() - 1 },
    });
    const name = "DEVSTUDIO_" + cfg.id.toUpperCase() + "_CREDENTIAL";
    const pick = (selection: string, runtime?: RuntimeHandle) => selectCredential(cfg, runtime, { [name]: selection, OPENAI_API_KEY: "unused-api-key" }, home);
    const selected = pick("login:chosen");
    assert(selected.ok && selected.file);
    assert.deepEqual(JSON.parse(selected.file.contents), { chosen: { type: "api", key: "keep-only-this" } });
    assert.match(pick("login:other").detail, /expired/);
    assert.match(pick("login").detail, /select one/);
    assert.match(pick("env:OPENROUTER_API_KEY").detail, /missing/);
    assert.match(pick("env:PATH").detail, /unsupported/);
    assert.match(pick("login:chosen", docker).detail, /docker.*API credential/);
    assert.equal(pick("env:OPENAI_API_KEY", docker).ok, true);
    assert.equal(pick("env:OPENAI_API_KEY", { runtime: "remote", executionRuntime: "native" } as RuntimeHandle).ok, false);
  }
  login(home, claude.credentialFiles[0], { claudeAiOauth: { accessToken: "expired-token", expiresAt: Date.now() - 1000 } });
  assert.match(selectCredential(claude, undefined, { DEVSTUDIO_CLAUDE_CREDENTIAL: "login" }, home).detail, /expired/);
  const jwt = "header." + Buffer.from(JSON.stringify({ exp: 100 })).toString("base64url") + ".sig";
  login(home, codex.credentialFiles[0], { tokens: { access_token: jwt } });
  assert.match(selectCredential(codex, undefined, {}, home).detail, /expired/);
  login(home, codex.credentialFiles[0], { OPENAI_API_KEY: "codex-key", ignored: "not-scoped" });
  const cc = selectCredential(codex, undefined, {}, home);
  assert(cc.ok && cc.file);
  assert.deepEqual(JSON.parse(cc.file.contents), { OPENAI_API_KEY: "codex-key" });
  const route = selectCredential(claude, undefined, { DEVSTUDIO_CLAUDE_CREDENTIAL: "env:OPENROUTER_API_KEY", OPENROUTER_API_KEY: "selected-router" }, home);
  assert(route.ok);
  assert.deepEqual(route.env, { ANTHROPIC_AUTH_TOKEN: "selected-router", ANTHROPIC_BASE_URL: "https://openrouter.ai/api", ANTHROPIC_API_KEY: "" });
  assert.equal(selectCredential(claude, docker, { DEVSTUDIO_CLAUDE_CREDENTIAL: "env:OPENROUTER_API_KEY", OPENROUTER_API_KEY: "selected-router" }, home).ok, false);
});

test("preflight reads the staged login from launch HOME, detects a missing CLI, redacts streams, and releases on cancellation", async t => {
  const root = mkdtempSync(join(tmpdir(), "devstudio-desktop-auth-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const user = join(root, "user");
  const workspace = join(root, "checkout");
  const runtime = new NativeRuntimeAdapter(new ArtifactStore(root));
  const handle = await runtime.provision(plan, workspace);
  t.after(() => runtime.release(handle));
  const previous = { WSL_DISTRO_NAME: process.env.WSL_DISTRO_NAME, HOME: process.env.HOME, DEVSTUDIO_PI_CREDENTIAL: process.env.DEVSTUDIO_PI_CREDENTIAL };
  t.after(() => { for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  delete process.env.WSL_DISTRO_NAME; // use the test account home on both macOS and WSL
  process.env.HOME = user;
  delete process.env.DEVSTUDIO_PI_CREDENTIAL;
  const userInfo = os.userInfo();
  t.mock.method(os, "userInfo", () => ({ ...userInfo, homedir: user }));
  login(user, ".config/devstudio/harness-credentials.json", { pi: "login:chosen" });
  const value = "scoped-synthetic-test-token";
  login(user, pi.credentialFiles[0], { chosen: { type: "api_key", key: value }, other: { type: "api_key", key: "must-stay-in-host-home" } });
  handle.env.PATH = "/usr/bin:/bin"; // pi is deliberately absent in this executing runtime
  const discovery = await discoverHarnessCommand(process.execPath, ["-e", "console.log(JSON.stringify({ home: process.env.HOME, selection: process.env.DEVSTUDIO_PI_CREDENTIAL }))"]);
  assert.equal(discovery.code, 0);
  const found = JSON.parse(discovery.stdout);
  assert.notEqual(found.home, user);
  assert.equal(found.selection, undefined);
  assert.equal(existsSync(found.home), false);
  const adapter = piAdapter();
  const probes = await adapter.preflight(lease, handle);
  assert.equal(probes.ok, false);
  assert.match(probes.checks.find(c => c.probe === "pi.executable")!.detail, /pi on native.*unavailable/);
  assert.equal(probes.checks.find(c => c.probe === "pi.authentication")?.ok, true);
  assert(!JSON.stringify(probes).includes(value));
  assert.throws(() => credentialGuard(handle)("+++" + value), /output contains the selected credential/);
  const home = harnessHome(handle)!;
  const staged = join(home, pi.credentialFiles[0]);
  assert(!home.startsWith(workspace));
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.equal(statSync(staged).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(staged, "utf8"))), ["chosen"]);
  assert.equal((await runtimeCommand(handle, 'test ! -e "$HOME/.pi/agent/auth.json"')).code, 0);
  const output: string[] = [];
  let exited = false;
  await runtime.launch(handle, { command: process.execPath, args: ["-e", "const key=JSON.parse(require('fs').readFileSync(process.env.HOME+'/.pi/agent/auth.json')).chosen.key; console.log(key); console.error(key); setInterval(()=>{}, 1e3)"], env: harnessLaunchEnv(handle), cwd: workspace },
    (stream, line) => output.push(stream + " " + line), () => { exited = true; });
  for (let i = 0; i < 100 && output.length < 2; i++) await delay(20);
  assert.deepEqual(output.sort(), ["stderr [secret]", "stdout [secret]"]);
  rmSync(staged);
  assert.match((await probeCredential(handle, pi)).detail, /unavailable from the private harness home/);
  await runtime.release(handle);
  for (let i = 0; i < 100 && !exited; i++) await delay(20);
  assert.equal(exited, true);
  assert.equal(existsSync(home), false);
  assert(existsSync(join(user, pi.credentialFiles[0])));
});


test("an accidental credential in CLI output and a staged source edit stays out of ledger, checkpoint and artifact evidence", async t => {
  const root = mkdtempSync(join(tmpdir(), "devstudio-desktop-evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const source = join(root, "source");
  mkdirSync(bin); mkdirSync(source);
  const value = "disposable-d4-evidence-canary";
  const env = { PATH: bin + ":" + process.env.PATH, DEVSTUDIO_PI_CREDENTIAL: "env:OPENAI_API_KEY", OPENAI_API_KEY: value,
    DEVSTUDIO_PLANNER_HARNESS: "off" };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, old] of Object.entries(previous)) if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  Object.assign(process.env, env);
  writeFileSync(join(bin, "pi"), [
    "#!/bin/sh", 'if [ "$1" = "--version" ]; then echo 0.82.1; exit 0; fi',
    'echo "$OPENAI_API_KEY" >&2', 'echo "$OPENAI_API_KEY" > result.txt',
    `echo '{"type":"tool_execution_start","toolName":"edit"}'`,
  ].join("\n") + "\n", { mode: 0o700 });
  await checkedGit(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "result.txt"), "before\n");
  await checkedGit(source, "add", "-A");
  await checkedGit(source, "-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "baseline");
  const studio = await createPlatform({ dataDir: join(root, "data") });
  const repo = await studio.registerRepository(source);
  const initiative = await studio.createInitiative("Edit result", "Update result.txt", [repo.id], "feature", { test: "true" });
  const approved = await studio.planInitiative(initiative.id);
  studio.approvePlan(approved.id);
  const run = await studio.engine.dispatch(approved.id, approved.packages[0].metadata.id, { harness: "pi", runnerId: studio.local.runnerId, network: "approved-registry" });
  for (let i = 0; i < 400 && !["Failed", "Succeeded"].includes(run.state); i++) await delay(100);
  assert.equal(run.state, "Failed");
  assert.match(run.error ?? "", /output contains the selected credential/);
  assert.equal(run.checkpointRef, undefined);
  assert.equal(run.changeSetId, undefined);
  assert(!JSON.stringify(studio.ledger.query({ executionId: run.executionId, limit: 0 })).includes(value));
  const artifacts = studio.artifacts.root;
  for (const dir of readdirSync(artifacts)) {
    for (const name of readdirSync(join(artifacts, dir))) assert(!readFileSync(join(artifacts, dir, name)).includes(value));
  }
});

test("a helper continuing after its CLI exits cannot rewrite the released harness home", async t => {
  const root = mkdtempSync(join(tmpdir(), "devstudio-teardown-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runtime = new NativeRuntimeAdapter(new ArtifactStore(root));
  const handle = await runtime.provision(plan, join(root, "checkout"));
  t.after(() => runtime.release(handle));
  const home = harnessHome(handle)!;
  const helper = [
    "const fs = require('node:fs');",
    "process.on('SIGTERM', () => {});",
    "fs.writeFileSync('helper-ready', 'yes');",
    "setInterval(() => { fs.mkdirSync(process.env.HOME, { recursive: true }); fs.writeFileSync(process.env.HOME + '/cache', 'active'); }, 20);",
  ].join("\n");
  const launcher = "require('node:child_process').spawn(process.execPath, ['-e', " + JSON.stringify(helper) + "], { stdio: 'ignore' }); setInterval(() => {}, 1000);";
  await runtime.launch(handle, { command: process.execPath, args: ["-e", launcher], env: harnessLaunchEnv(handle), cwd: handle.workspacePath },
    () => {}, () => {});
  for (let i = 0; i < 100 && !existsSync(join(handle.workspacePath, "helper-ready")); i++) await delay(20);
  assert(existsSync(join(handle.workspacePath, "helper-ready")));
  await runtime.release(handle);
  await delay(100);
  assert.equal(existsSync(home), false);
});

test("GUI-launched runners use saved native selectors in their own home and reject credential values", t => {
  const root = mkdtempSync(join(tmpdir(), "devstudio-selector-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const distro = join(root, "distro");
  const windows = join(root, "Windows User");
  const config = ".config/devstudio/harness-credentials.json";
  const clean = { HOME: windows, WSL_DISTRO_NAME: "ChosenDistro" };
  login(windows, config, { pi: "login:windows" });
  login(windows, pi.credentialFiles[0], { windows: { type: "api_key", key: "windows-token" } });
  const home = runnerCredentialHome(clean, distro);
  assert.equal(home, distro);
  assert.equal(selectCredential(pi, undefined, clean, home).ok, false);
  login(home, config, { codex: "login", claude: "login", pi: "login:anthropic", opencode: "login:openrouter" });
  login(home, codex.credentialFiles[0], { OPENAI_API_KEY: "codex-test-login" });
  login(home, claude.credentialFiles[0], { claudeAiOauth: { accessToken: "claude-test-login", expiresAt: Date.now() + 60_000 } });
  for (const cfg of [pi, opencode]) {
    login(home, cfg.credentialFiles[0], { anthropic: { type: "api", key: "pi-test-login" }, openrouter: { type: "api", key: "opencode-test-login" } });
  }
  for (const cfg of [codex, claude, pi, opencode]) {
    const pick = selectCredential(cfg, undefined, clean, home);
    assert(pick.ok, cfg.id);
    assert.equal(pick.secrets.length, 1);
    assert.equal(pick.secrets[0], cfg.id + "-test-login");
  }
  const override = { ...clean, DEVSTUDIO_PI_CREDENTIAL: "env:OPENAI_API_KEY", OPENAI_API_KEY: "process-override" };
  const explicit = selectCredential(pi, undefined, override, home);
  assert(explicit.ok && explicit.env.OPENAI_API_KEY === "process-override");
  for (const bad of [{ codex: "raw-credential-value" }, { pi: { key: "raw-credential-value" } }, { invalid: "login" }, { pi: "env:PATH" }]) {
    login(home, config, bad);
    const denied = selectCredential(pi, undefined, { ...clean, OPENAI_API_KEY: "fallback-forbidden" }, home);
    assert.equal(denied.ok, false);
    assert.match(denied.detail, /invalid credential selection file/);
    assert(!denied.detail.includes("raw-credential-value"));
    assert.equal(selectCredential(pi, undefined, override, home).ok, true);
  }
});
