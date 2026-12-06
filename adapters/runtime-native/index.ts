import { privateDirectory, protectWindowsSource, windowsCommand, windowsEnv, windowsJob } from "./windows.ts";
import { createHarnessHome, harnessHome, harnessRedactor, releaseHarnessCredentials } from "../harness-common/credentials.ts";
import { nativePlatform } from "../../packages/common/platform.ts";
import { STAGE_ALL } from "../../packages/common/fsutil.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, realpathSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import type { RuntimeAdapter, RuntimeCapabilities, PhysicalRuntimePlan, RuntimeHandle, ExecutionPolicy, EnforcementReport, HydrationBundle, HydrationResult, LaunchSpec, ProcessHandle, RuntimeStatus, CheckpointRef } from "../../packages/contracts/index.ts";
import { newId } from "../../packages/common/canonical.ts";
import { git, run } from "../../packages/common/fsutil.ts";
import type { ArtifactStore } from "../../packages/artifact-store/cas.ts";

const SAFE_ENV = ["PATH", "LANG", "LC_ALL", "TERM", "TZ", "SHELL", "USER"];

/**
 * Native process runtime adapter (RUN-02) — trusted local development only.
 * The environment is constructed (never inherited): only allow-listed variables plus brokered credentials.
 * Limits that a plain process cannot enforce are reported as unsupported rather than simulated.
 */
export class NativeRuntimeAdapter implements RuntimeAdapter {
  readonly kind = "native" as const;
  private procs = new Map<string, ChildProcess>();
  constructor(private artifacts: ArtifactStore) {}

  async discover(): Promise<RuntimeCapabilities> {
    return { runtime: "native", available: true, isolation: ["process", "workspace-directory", "constructed-environment"], platform: nativePlatform() };
  }
  async provision(plan: PhysicalRuntimePlan, workspacePath: string, options?: { readOnlySource?: boolean }): Promise<RuntimeHandle> {
    const platform = nativePlatform();
    if (plan.platform && (platform.os !== plan.platform.os || platform.architecture !== plan.platform.architecture)) throw new Error("Native worker platform differs from the approved target");
    if (process.platform === "win32") {
      windowsJob();
      privateDirectory(workspacePath);
    }
    const home = join(workspacePath, ".devstudio", "home"); mkdirSync(home, { recursive: true });
    const env: Record<string, string> = { HOME: home, DEVSTUDIO_WORKSPACE: workspacePath, TMPDIR: join(workspacePath, ".devstudio", "tmp"), CI: "1", GIT_TERMINAL_PROMPT: "0" };
    mkdirSync(env.TMPDIR, { recursive: true });
    for (const k of SAFE_ENV) if (process.env[k]) env[k] = process.env[k]!;
    if (process.platform === "win32") Object.assign(env, windowsEnv(home, env.TMPDIR));
    const runtime: RuntimeHandle = { runtimeId: newId("RT"), runtime: "native", workspacePath, readOnlySource: options?.readOnlySource, env };
    createHarnessHome(runtime);
    return runtime;
  }
  async enforce(rt: RuntimeHandle, policy: ExecutionPolicy): Promise<EnforcementReport> {
    const enforced = ["cwd confined to private workspace", "environment constructed from allow-list (no inherited credentials)", "verification HOME/TMPDIR redirected into workspace, harness HOME private to this attempt", "Git transports disabled in child processes"];
    Object.assign(rt.env, {
      GIT_ALLOW_PROTOCOL: "", GIT_CONFIG_NOSYSTEM: "1",
    });
    const unsupported = [
      `network policy '${policy.network}' (native processes cannot enforce egress restrictions)`,
      `CPU/memory quota ${policy.cpu} vCPU / ${policy.memoryGB} GB (advisory only)`,
      "filesystem isolation beyond working directory (use Docker or a dedicated VM for a hard boundary — §32.2)",
    ];
    if (rt.readOnlySource) {
      if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
        const probe = await run("/usr/bin/sandbox-exec", this.readOnlyArgs(rt, "/usr/bin/true", []), { env: rt.env });
        if (probe.code) throw new Error(`read-only source sandbox unavailable: ${probe.stderr}`);
      } else if (process.platform === "linux") {
        const probe = await run("bwrap", this.readOnlyArgs(rt, "/usr/bin/true", []), { env: rt.env });
        if (probe.code) throw new Error(`read-only source sandbox unavailable: ${probe.stderr}`);
      } else if (process.platform === "win32") {
        await protectWindowsSource(rt, harnessHome(rt)!);
      } else throw new Error("read-only source requires a supported native sandbox or Docker");
      rt.enforcedReadOnlySource = true;
      enforced.push("source mounted or sandboxed read-only, private output writable");
    }
    return { enforced, unsupported, boundary: "process (trusted local)" };
  }
  async hydrate(rt: RuntimeHandle, bundle: HydrationBundle): Promise<HydrationResult> {
    const dir = join(rt.workspacePath, ".devstudio"); mkdirSync(dir, { recursive: true });
    const files: string[] = [];
    writeFileSync(join(dir, "context.json"), JSON.stringify(bundle.contextBundle, null, 2)); files.push(".devstudio/context.json");
    for (const [name, content] of Object.entries(bundle.instructionFiles)) { writeFileSync(join(dir, name), content); files.push(`.devstudio/${name}`); }
    return { files };
  }
  async launch(rt: RuntimeHandle, spec: LaunchSpec, onLine: (s: "stdout" | "stderr", l: string) => void, onExit: (c: number | null) => void): Promise<ProcessHandle> {
    if (rt.readOnlySource && !rt.enforcedReadOnlySource) throw new Error("read-only source sandbox was not established");
    const windows = process.platform === "win32";
    const env = { ...rt.env, ...spec.env };
    const launcher = windows ? windowsJob() : !rt.readOnlySource ? spec.command : process.platform === "darwin" ? "/usr/bin/sandbox-exec" : "bwrap";
    const args = windows ? [rt.readOnlySource ? "low" : "normal", ...windowsCommand(spec.command, spec.args, env)]
      : rt.readOnlySource ? this.readOnlyArgs(rt, spec.command, spec.args) : spec.args;
    const child = spawn(launcher, args, { cwd: spec.cwd, env, detached: !windows, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.procs.set(rt.runtimeId, child);
    const redact = harnessRedactor(rt);
    const pipe = (stream: NodeJS.ReadableStream | null, name: "stdout" | "stderr") => {
      let buf = "";
      stream?.setEncoding("utf8");
      stream?.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { onLine(name, redact(buf.slice(0, i))); buf = buf.slice(i + 1); } });
      stream?.on("end", () => { if (buf) onLine(name, redact(buf)); });
    };
    pipe(child.stdout, "stdout"); pipe(child.stderr, "stderr");
    if (!spec.keepStdinOpen) child.stdin?.end(spec.stdin);
    else if (spec.stdin !== undefined) child.stdin?.write(spec.stdin);
    child.stdin?.on("error", () => {}); // writeInput reports failures to the session
    child.on("error", (e) => onLine("stderr", `spawn error: ${e.message}`));
    child.on("close", async code => {
      // Background helpers can survive a successful CLI exit too.
      await this.terminate(rt);
      this.procs.delete(rt.runtimeId);
      onExit(code);
    });
    return { pid: child.pid ?? -1, runtimeId: rt.runtimeId };
  }
  async writeInput(rt: RuntimeHandle, text: string | null) {
    const stdin = this.procs.get(rt.runtimeId)?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) throw new Error("runtime input stream is closed");
    if (text === null) { stdin.end(); return; }
    await new Promise<void>((resolve, reject) => stdin.write(text, error => error ? reject(error) : resolve()));
  }
  private readOnlyArgs(rt: RuntimeHandle, command: string, args: string[]) {
    const state = realpathSync(join(rt.workspacePath, ".devstudio"));
    const agentHome = realpathSync(harnessHome(rt)!);
    if (process.platform === "darwin") {
      const profile = `(version 1) (allow default) (deny file-write*) (allow file-write* (subpath ${JSON.stringify(state)}) (subpath ${JSON.stringify(agentHome)}) (literal "/dev/null"))`;
      return ["-p", profile, command, ...args];
    }
    return ["--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", state, state, "--bind", agentHome, agentHome, "--", command, ...args];
  }
  async inspect(rt: RuntimeHandle): Promise<RuntimeStatus> { const p = this.procs.get(rt.runtimeId); return { alive: !!p && p.exitCode === null, detail: p ? `pid ${p.pid}` : "no process" }; }
  async checkpoint(rt: RuntimeHandle): Promise<CheckpointRef> {
    await git(rt.workspacePath, ...STAGE_ALL);
    const diff = (await git(rt.workspacePath, "diff", "--cached", "--binary", "HEAD")).stdout;
    return { checkpointId: newId("CKPT"), artifact: this.artifacts.put(diff, "text/x-diff") };
  }
  async terminate(rt: RuntimeHandle): Promise<void> {
    const p = this.procs.get(rt.runtimeId);
    if (!p?.pid) return;
    if (process.platform === "win32") {
      // The launcher owns the only handle to a kill-on-close Job Object.
      if (p.exitCode === null && p.signalCode === null && !p.killed) {
        const closed = new Promise<void>(done => p.once("close", () => done()));
        if (!p.kill()) throw new Error("Could not terminate the Windows job");
        await closed;
      }
      return;
    }
    const group = -p.pid;
    try { process.kill(group, "SIGTERM"); } catch { return; }
    // A CLI may exit before a helper in its process group. Keep its attempt HOME until the whole group stops.
    const alive = () => {
      try { process.kill(group, 0); return true; }
      catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    };
    const grace = Date.now() + 3000;
    while (alive() && Date.now() < grace) await new Promise(resolve => setTimeout(resolve, 25));
    if (alive()) { try { process.kill(group, "SIGKILL"); } catch { /* group exited */ } }
  }
  async release(rt: RuntimeHandle): Promise<void> {
    await this.terminate(rt);
    releaseHarnessCredentials(rt);
  }
}
export const hostInfo = () => ({ cpus: os.cpus().length, memGB: Math.round(os.totalmem() / 1024 ** 3) });
