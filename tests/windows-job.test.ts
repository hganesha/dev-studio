import { DATA, waitFor } from "./helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localWindowsPath, npmEntry, powerShellArgs, powerShellInvocation, frameworkProbe, qualifyWindowsWorker } from "../adapters/runtime-native/windows.ts";
import { NativeRuntimeAdapter } from "../adapters/runtime-native/index.ts";
import { runtimeCommand } from "../packages/verification-engine/runtime.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import type { ExecutionPolicy, PhysicalRuntimePlan } from "../packages/contracts/index.ts";

test("Win32 rejects UNC, device, ADS, traversal and ambiguous paths", () => {
  const path = "C:\\Build Agent\\work\\a.cs";
  assert.equal(localWindowsPath(path), path);
  for (const input of ["C:relative", "\\\\host\\share", "\\\\?\\C:\\work", "C:\\foo:secret", "C:\\..\\repo", "C:\\bin\\NUL.txt", "C:\\x.\\y", "C:\\a/b"]) {
    assert.throws(() => localWindowsPath(input), /local Windows path/);
  }
});

test("Windows npm shim resolution extracts package scripts without evaluating shell input", () => {
  assert.equal(npmEntry('"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*'), "node_modules\\@openai\\codex\\bin\\codex.js");
  assert.equal(npmEntry('node "%~dp0\\node_modules\\cli\\bin\\cli.cjs" %*'), "node_modules\\cli\\bin\\cli.cjs");
  for (const shim of ['evil.exe "%1"', 'node "%dp0%\\node_modules\\app\\..\\bad.js" %*', 'cmd /c "%dp0%\\launch.cmd" %*']) assert.equal(npmEntry(shim), undefined);
});

test("PowerShell verification keeps executable arguments literal, propagates errors and rejects missing net48 packs", () => {
  const invocation = powerShellInvocation(["C:\\Program Files\\node.exe", "it's $HOME; &whoami"]);
  assert.equal(invocation, "& 'C:\\Program Files\\node.exe' 'it''s $HOME; &whoami'");
  const flags = powerShellArgs(invocation);
  assert.deepEqual(flags.slice(0, -1), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  const decoded = Buffer.from(flags.at(-1)!, "base64").toString("utf16le");
  assert.ok(decoded.includes(invocation));
  assert.ok(decoded.endsWith("exit $LASTEXITCODE"));
  assert.equal(frameworkProbe({ code: 0, stdout: "MSBuild 17", stderr: "" }, {}).code, 1);
});

test("real Windows Job Object cancels grandchildren and low integrity protects tracked files", {
  skip: process.platform !== "win32" || process.env.DEVSTUDIO_TEST_WIN32 !== "1", timeout: 90_000,
}, async t => {
  await qualifyWindowsWorker();
  const dir = join(DATA, "Windows build space");
  mkdirSync(dir);
  writeFileSync(join(dir, "tracked.txt"), "original");
  const adapter = new NativeRuntimeAdapter(new ArtifactStore(DATA));
  const rt = await adapter.provision({} as PhysicalRuntimePlan, dir, { readOnlySource: true });
  t.after(() => adapter.release(rt));
  await adapter.enforce(rt, { network: "approved-registry", cpu: 1, memoryGB: 1 } as ExecutionPolicy);
  const write = await runtimeCommand(rt, "Set-Content -LiteralPath tracked.txt -Value bad");
  assert.notEqual(write.code, 0);
  assert.equal(readFileSync(join(dir, "tracked.txt"), "utf8"), "original");
  assert.equal((await runtimeCommand(rt, "Set-Content -LiteralPath .devstudio/findings.json -Value '{}'")).code, 0);
  let pid = 0;
  const script = "const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)']); console.log(c.pid); setTimeout(()=>{},30000)";
  await adapter.launch(rt, { command: process.execPath, args: ["-e", script], cwd: dir, env: {} }, (stream, line) => {
    if (stream === "stdout") pid = Number(line);
  }, () => {});
  await waitFor(() => pid > 0, 10_000);
  await adapter.terminate(rt);
  await waitFor(() => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  }, 5000);
});
