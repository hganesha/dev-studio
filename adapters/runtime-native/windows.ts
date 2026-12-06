import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { win32 as path } from "node:path";
import { fileURLToPath } from "node:url";
import { run, type ExecResult } from "../../packages/common/fsutil.ts";
import type { RuntimeHandle } from "../../packages/contracts/index.ts";

export function localWindowsPath(value: string) {
  if (!/^[a-z]:\\/i.test(value) || value.slice(3).split("\\").some(part =>
    !part || /[. ]$|[<>:"|?*/\x00-\x1f]/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error("Native worker requires an unambiguous local Windows path");
  }
  return value;
}

function system(name: string) {
  if (process.platform !== "win32" || !process.env.SystemRoot) throw new Error("Windows native worker unavailable");
  return localWindowsPath(path.join(process.env.SystemRoot, "System32", name));
}

let owner: string | undefined;
export function privateDirectory(folder: string) {
  localWindowsPath(folder);
  if (lstatSync(folder).isSymbolicLink() || realpathSync.native(folder).toLowerCase() !== folder.toLowerCase()) throw new Error("Worker directory must not be redirected");
  owner ??= execFileSync(system("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }).match(/S-1-\d+(?:-\d+)+/)?.[0];
  if (!owner) throw new Error("Worker SID unavailable");
  execFileSync(system("icacls.exe"), [folder, "/inheritance:r", "/grant:r", "*" + owner + ":(OI)(CI)F", "*S-1-5-18:(OI)(CI)F"], { windowsHide: true });
}

let executable: string | undefined;
export function windowsJob() {
  if (!executable) {
    const dir = mkdtempSync(path.join(tmpdir(), "devstudio-job-"));
    try {
      privateDirectory(dir);
      const out = path.join(dir, "WindowsJob.exe");
      const compiler = path.join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
      execFileSync(compiler, ["/nologo", "/noconfig", "/r:System.dll", "/out:" + out, fileURLToPath(new URL("./WindowsJob.cs", import.meta.url))],
        { cwd: dir, windowsHide: true, timeout: 30_000 });
      process.once("exit", () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* still shutting down */ } });
      executable = out;
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  }
  return executable;
}

// npm launchers are command scripts. Resolve only a direct package entry point,
// never interpolate arguments into cmd.exe or evaluate a shim as shell input.
export function npmEntry(shim: string) {
  const match = /"%(?:dp0%|~dp0)[\\/]?(node_modules[\\/](?:@[\w.-]+[\\/])?[\w.-]+(?:[\\/][\w.-]+)+\.(?:[cm]?js))"\s+%\*/i.exec(shim);
  const parts = match?.[1].split(/[\\/]/);
  return parts && parts.every(p => p !== "." && p !== "..") ? parts.join("\\") : undefined;
}

export function windowsCommand(cmd: string, args: string[], env: NodeJS.ProcessEnv) {
  if (path.isAbsolute(cmd)) {
    if (!/\.exe$/i.test(cmd)) throw new Error("An executable is required");
    return [localWindowsPath(cmd), ...args];
  }
  if (!/^[a-z0-9_-]+(?:\.exe)?$/i.test(cmd)) throw new Error("Invalid worker command");
  if (/^node(?:\.exe)?$/i.test(cmd)) return [process.execPath, ...args];
  const name = cmd.replace(/\.exe$/i, "");
  for (const raw of (env.PATH ?? "").split(";")) {
    const dir = raw.replace(/^"(.*)"$/, "$1");
    if (!/^[a-z]:\\/i.test(dir)) continue;
    const exe = path.join(dir, name + ".exe");
    if (existsSync(exe)) return [localWindowsPath(exe), ...args];
    const shim = path.join(dir, name + ".cmd");
    if (!existsSync(shim)) continue;
    const entry = npmEntry(readFileSync(shim, "utf8"));
    if (entry && existsSync(path.join(dir, entry))) return [process.execPath, localWindowsPath(path.join(dir, entry)), ...args];
  }
  throw new Error("Windows executable unavailable: " + cmd);
}

let msbuildDir: string | undefined;
export function windowsEnv(home: string, temp: string) {
  const env: Record<string, string> = {};
  for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData", "PROCESSOR_ARCHITECTURE"]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  const finder = path.join(env["ProgramFiles(x86)"] ?? "", "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (msbuildDir === undefined) {
    msbuildDir = "";
    if (path.isAbsolute(finder) && existsSync(finder)) {
      const file = execFileSync(finder, ["-latest", "-products", "*", "-requires", "Microsoft.Component.MSBuild", "-find", "MSBuild\\**\\Bin\\MSBuild.exe"],
        { encoding: "utf8", timeout: 8000, windowsHide: true }).trim().split(/\r?\n/)[0];
      if (file && existsSync(file)) msbuildDir = path.dirname(localWindowsPath(file));
    }
  }
  const app = path.join(home, "AppData");
  const windows = { ...env, HOME: home, USERPROFILE: home, APPDATA: path.join(app, "Roaming"), LOCALAPPDATA: path.join(app, "Local"),
    TEMP: temp, TMP: temp, TMPDIR: temp, PATH: [msbuildDir, path.dirname(process.execPath), ...(process.env.PATH ?? "").split(";").filter(p => /^[a-z]:\\/i.test(p))].filter(Boolean).join(";"),
    DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1", MSBUILDDISABLENODEREUSE: "1" };
  for (const dir of [windows.APPDATA, windows.LOCALAPPDATA]) mkdirSync(dir, { recursive: true });
  return windows;
}

export function powerShellArgs(command: string) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
    "Remove-Item Alias:curl -Force -ErrorAction SilentlyContinue",
    "$global:LASTEXITCODE = 0",
    command,
    "if (-not $?) { exit 1 }",
    "exit $LASTEXITCODE",
  ].join("\r\n");
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

export async function windowsCheck(rt: RuntimeHandle, command: string, timeoutMs: number, extra: Record<string, string>): Promise<ExecResult> {
  if (rt.readOnlySource && !rt.enforcedReadOnlySource) throw new Error("Windows source protection unavailable");
  const env = { ...rt.env, ...extra };
  const shell = system("WindowsPowerShell\\v1.0\\powershell.exe");
  const result = await run(windowsJob(), [rt.readOnlySource ? "low" : "normal", shell, ...powerShellArgs(command)], { cwd: rt.workspacePath, env, timeoutMs });
  return command === "msbuild -version" ? frameworkProbe(result, env) : result;
}

export async function protectWindowsSource(rt: RuntimeHandle, agentHome: string) {
  const state = path.join(rt.workspacePath, ".devstudio");
  const pending = [rt.workspacePath];
  while (pending.length) {
    const dir = pending.pop()!;
    for (const entry of readdirSync(dir)) {
      const file = localWindowsPath(path.join(dir, entry));
      const stat = lstatSync(file);
      if (stat.isSymbolicLink() || realpathSync.native(file).toLowerCase() !== file.toLowerCase()) {
        throw new Error("Windows read-only source cannot contain reparse links");
      }
      if (stat.isDirectory()) pending.push(file);
    }
  }
  // Medium integrity on source. Only the private output and attempt home are
  // labelled low. A low-integrity process cannot change the source owner/DACL.
  for (const [dir, level] of [[rt.workspacePath, "M"], [state, "L"], [agentHome, "L"]]) {
    execFileSync(system("icacls.exe"), [dir, "/setintegritylevel", "(OI)(CI)" + level, "/T", "/L"], { windowsHide: true, timeout: 20_000 });
  }
  const probe = "const f=require('fs');for(const p of ['.devstudio/readonly-probe',process.argv[1]]){f.writeFileSync(p,'ok',{flag:'wx'});f.unlinkSync(p)}" +
    "try{f.writeFileSync('.readonly-probe','fail',{flag:'wx'});process.exit(1)}catch(e){if(!['EACCES','EPERM'].includes(e.code))throw e}";
  const result = await run(windowsJob(), ["low", process.execPath, "-e", probe, path.join(agentHome, "readonly-probe")], { cwd: rt.workspacePath, env: rt.env, timeoutMs: 8000 });
  if (result.code) throw new Error("Windows low-integrity read-only probe failed");
}

export function powerShellInvocation(argv: string[]) {
  return "& " + argv.map(a => "'" + a.replaceAll("'", "''") + "'").join(" ");
}

export async function windowsProbe(command: string, args: string[], home: string) {
  try {
    const env = { ...windowsEnv(home, home), CI: "1" };
    const [executable, ...argv] = windowsCommand(command, args, env);
    const result = await run(executable, argv, { cwd: home, env, timeoutMs: 8000 });
    return command === "msbuild" && args.join(" ") === "-version" ? frameworkProbe(result, env) : result;
  } catch {
    return { code: 127, stderr: "Windows executable unavailable", stdout: "" };
  }
}

// Confirm the framework reference assemblies as well as MSBuild. A current
// .NET SDK or the framework redistributable alone cannot compile net48.
export function frameworkProbe(result: ExecResult, env: NodeJS.ProcessEnv): ExecResult {
  const root = env["ProgramFiles(x86)"];
  if (result.code || !root || !existsSync(path.join(root, "Reference Assemblies", "Microsoft", "Framework", ".NETFramework", "v4.8", "mscorlib.dll"))) {
    return { code: 1, stdout: "", stderr: "MSBuild and .NET Framework 4.8 targeting pack are required" };
  }
  return { ...result, stdout: result.stdout + "\n.NET Framework targeting pack 4.8.0\n" };
}

// A Windows native worker is ineligible until it has demonstrated both a
// working restricted child and job-tree cleanup using the actual worker SID.
export async function qualifyWindowsWorker() {
  const dir = mkdtempSync(path.join(tmpdir(), "devstudio-win32-probe-"));
  try {
    privateDirectory(dir);
    const root = path.join(dir, "source"), home = path.join(dir, "agent");
    const state = path.join(root, ".devstudio");
    mkdirSync(state, { recursive: true });
    mkdirSync(home);
    const env = windowsEnv(home, home);
    const rt: RuntimeHandle = { runtimeId: "win32-probe", runtime: "native", workspacePath: root, env, readOnlySource: true };
    await protectWindowsSource(rt, home);
    const child = "setTimeout(()=>{},10000)";
    const script = "const c=require('child_process').spawn(process.execPath,['-e',process.argv[1]],{stdio:'ignore'});console.log(c.pid);c.unref()";
    const result = await run(windowsJob(), ["normal", process.execPath, "-e", script, child], { cwd: root, env, timeoutMs: 8000 });
    const pid = Number(result.stdout.trim());
    if (result.code || !Number.isSafeInteger(pid) || pid <= 0) throw new Error("Windows child process probe failed");
    for (let i = 0; i < 40; i++) {
      try { process.kill(pid, 0); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return; throw error; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error("Windows job did not terminate its child process");
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}
