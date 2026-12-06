import { windowsCheck } from "../../adapters/runtime-native/windows.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkedGit, run, type ExecResult } from "../common/fsutil.ts";
import type { ComponentRegistry } from "../environment-factory/component-registry.ts";
import type { EnvironmentRecord, RuntimeAdapter, RuntimeHandle, RuntimeKind } from "../contracts/index.ts";

/**
 * Runs one command in a runtime. `purpose: "check"` marks a step's own check: on a remote runtime only such a command carries
 * the runner's opted-in secrets. `secretEnv` (those secrets, on the runner) is added to that one process's environment only:
 * for Docker it is passed by name (`-e NAME`) so no value appears on a command line.
 */
export function runtimeCommand(runtime: RuntimeHandle, command: string, timeoutMs = 600_000,
  { purpose, secretEnv = {} }: { purpose?: "check"; secretEnv?: Record<string, string> } = {}): Promise<ExecResult> {
  if (runtime.runCommand) return runtime.runCommand(command, timeoutMs, purpose ? { purpose } : undefined);
  if (runtime.runtime === "docker") {
    const names = Object.keys(secretEnv).flatMap(name => ["-e", name]);
    return run("docker", ["exec", ...names, "-w", "/workspace", runtime.runtimeId, "sh", "-c", command], { timeoutMs, env: names.length ? { ...process.env, ...secretEnv } : undefined });
  }
  if (runtime.runtime !== "native") throw new Error(`verification unavailable on ${runtime.runtime}`);
  if (process.platform === "win32") return windowsCheck(runtime, command, timeoutMs, secretEnv);
  return run("bash", ["--noprofile", "--norc", "-c", command], { cwd: runtime.workspacePath, env: { ...runtime.env, ...secretEnv }, timeoutMs });
}

export type VerifyTree = (source: string, commit: string, environment: EnvironmentRecord, command: string, overlay?: { commit: string; paths: string[] }) => Promise<ExecResult>;

export function createTreeVerifier(adapters: Partial<Record<RuntimeKind, RuntimeAdapter>>, isLocalRunner = (_: string) => true, registry?: ComponentRegistry): VerifyTree {
  return async (source, commit, environment, command, overlay) => {
    const plan = environment.compiled.physicalPlan;
    if (!plan) throw new Error("verification requires a physical runtime plan");
    const remote = !isLocalRunner(plan.runnerId);
    const adapter = remote && (plan.runtime === "native" || plan.runtime === "docker") ? adapters.remote : adapters[plan.runtime];
    if (!adapter) throw new Error(`verifier runtime unavailable: ${plan.runtime}`);
    if (!environment.compiled.lock || plan.environmentDigest !== environment.compiled.lock.environmentDigest) {
      throw new Error("verification environment does not match the locked plan");
    }
    const dir = mkdtempSync(join(tmpdir(), "devstudio-verify-"));
    let runtime: RuntimeHandle | undefined;
    try {
      await checkedGit(dir, "init", "-q");
      await checkedGit(dir, "fetch", "-q", source, commit);
      await checkedGit(dir, "checkout", "-q", "--detach", commit);
      if (overlay?.paths.length) {
        for (const path of overlay.paths) {
          if (path.split("/").some(part => !part || [".", "..", ".git", ".devstudio"].includes(part))) throw new Error("invalid regression overlay path");
        }
        await checkedGit(dir, "fetch", "-q", source, overlay.commit);
        for (const path of overlay.paths) {
          const entry = await checkedGit(dir, "--literal-pathspecs", "ls-tree", "-z", overlay.commit, "--", path);
          if (!/^100(?:644|755) blob [a-f0-9]+\t/.test(entry)) throw new Error(`regression input must be a regular file: ${path}`);
        }
        await checkedGit(dir, "--literal-pathspecs", "checkout", overlay.commit, "--", ...overlay.paths);
      }
      runtime = await adapter.provision(plan, dir, { executionId: environment.executionId, imageId: environment.runtimeImageId, serviceImageIds: environment.runtimeServiceImages });
      await adapter.enforce(runtime, { network: environment.compiled.logicalPlan!.security.network, allowPaths: [dir],
        denyPaths: [source], privileged: false, cpu: plan.resources.cpu, memoryGB: plan.resources.memoryGB });
      if ((runtime.executionRuntime ?? runtime.runtime) === "native" && registry) {
        const checks = environment.compiled.graph.nodes.filter(n => !n.optional).flatMap(n => {
          const native = registry.get(n.componentId)?.spec.bindings.native;
          return native?.versionRegex ? [{ node: n, probe: native.probe, regex: native.versionRegex }] : [];
        });
        await Promise.all(checks.map(async ({ node, probe, regex }) => {
          const result = await runtimeCommand(runtime!, probe, 15_000);
          const observed = (result.stdout + "\n" + result.stderr).match(new RegExp(regex))?.[1];
          if (result.code || observed !== node.resolvedVersion) throw new Error(`verifier toolchain drift: ${node.componentId} pinned ${node.resolvedVersion}, observed ${observed ?? "unavailable"}`);
        }));
      }
      return await runtimeCommand(runtime, command, undefined, { purpose: "check" });
    } finally {
      try { if (runtime) await adapter.release(runtime); }
      finally { rmSync(dir, { recursive: true, force: true }); }
    }
  };
}
