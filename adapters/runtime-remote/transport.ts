import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  LaunchDescriptor, CheckpointRef, EnforcementReport, ExecutionPolicy, HarnessId, HydrationBundle,
  HydrationResult, LaunchSpec, PhysicalRuntimePlan, ProcessHandle, ProvisionOptions, RuntimeAdapter,
  RuntimeCapabilities, RuntimeHandle, RuntimeStatus,
} from "../../packages/contracts/index.ts";
import { checkedGit } from "../../packages/common/fsutil.ts";
import { newId } from "../../packages/common/canonical.ts";
import type { ToolBinding } from "../../packages/studio-tools/broker.ts";
import type { ArtifactStore } from "../../packages/artifact-store/cas.ts";
import { RunnerJobs, type JobOperations, type Operation } from "../../packages/runner-transport/jobs.ts";
import { scrubSecrets } from "../../packages/persistence/secrets.ts";
import { applyTransportPatch, checkPatch, exportWorkspace } from "../../packages/runner-transport/workspace.ts";

/** The secrets one remote runtime's commands receive, resolved when each command is sent (see SecretStore.forRunner). */
export type RunnerSecrets = (plan: { runnerId: string; poolId?: string }) => Record<string, string>;

export class PullRuntimeAdapter implements RuntimeAdapter {
  readonly kind = "remote" as const;
  constructor(private jobs: RunnerJobs, private artifacts: ArtifactStore, private secrets: RunnerSecrets = () => ({})) {}

  supportsStudioTools(runnerId: string) { return this.jobs.supportsStudioTools(runnerId); }
  openStudioTools(rt: RuntimeHandle, binding: ToolBinding) { return this.jobs.tools.open(rt, binding); }

  async discover(): Promise<RuntimeCapabilities> {
    return { runtime: "remote", available: true, isolation: ["runner-authenticated-pull", "private-workspace"], platform: { os: "linux", architecture: "amd64" } };
  }

  private lost = new WeakSet<RuntimeHandle>();
  abandon(rt: RuntimeHandle) {
    this.lost.add(rt);
    this.jobs.unbind(rt.runtimeId);
    this.jobs.tools.closeRuntime(rt.runtimeId);
  }

  private call<K extends Operation>(rt: RuntimeHandle, operation: K, input: JobOperations[K]["input"], timeout?: number) {
    if (this.lost.has(rt)) throw new Error("runner assignment was lost");
    if (!rt.runnerId) throw new Error("remote runtime is missing its runner identity");
    return this.jobs.call(rt.runnerId, rt.runtimeId, operation, input, timeout);
  }

  async provision(plan: PhysicalRuntimePlan, workspacePath: string, options?: ProvisionOptions): Promise<RuntimeHandle> {
    const runtime: RuntimeHandle = {
      runtime: "remote", runtimeId: newId("RJOB"), runnerId: plan.runnerId, executionRuntime: plan.runtime, workspacePath,
      readOnlySource: options?.readOnlySource, env: {},
      // secrets go with a step's checks only, looked up at the point of use, for this runner only, and never kept on the handle
      runCommand: async (command, timeout = 600_000, opts) => {
        const secrets = opts?.purpose === "check" ? this.secrets({ runnerId: plan.runnerId, poolId: plan.poolId }) : {};
        const result = await this.call(runtime, "command", { command, timeoutMs: timeout, ...(Object.keys(secrets).length && { secrets }) }, timeout + 10_000);
        const values = Object.values(secrets);
        return values.length ? { ...result, stdout: scrubSecrets(result.stdout, values), stderr: scrubSecrets(result.stderr, values) } : result;
      },
    };
    try {
      const workspace = this.jobs.bind(runtime.runtimeId, options?.executionId);
      const storage = this.jobs.objects && this.jobs.supportsObjects(plan.runnerId) ? { objects: this.jobs.objects, workspace } : undefined;
      const source = await exportWorkspace(workspacePath, storage);
      const info = await this.call(runtime, "provision", { plan, source, options }, 35 * 60_000);
      return Object.assign(runtime, info);
    } catch (error) {
      await this.release(runtime).catch(() => {});
      throw error;
    }
  }

  enforce(rt: RuntimeHandle, policy: ExecutionPolicy): Promise<EnforcementReport> {
    return this.call(rt, "enforce", { policy });
  }

  hydrate(rt: RuntimeHandle, bundle: HydrationBundle): Promise<HydrationResult> {
    return this.call(rt, "hydrate", bundle);
  }

  probeIntegrations(rt: RuntimeHandle, harness: HarnessId) { return this.call(rt, "probeIntegrations", { harness }); }

  async preflight(rt: RuntimeHandle, harness: HarnessId, launchDescriptor?: LaunchDescriptor, credentialSource?: string) {
    const result = await this.call(rt, "preflight", { harness, launchDescriptor, ...(credentialSource && { credentialSource }) });
    if (launchDescriptor && result.integrationId !== launchDescriptor.integrationId) {
      throw new Error("runner did not acknowledge the requested launch integration");
    }
    return result;
  }

  async launch(rt: RuntimeHandle, spec: LaunchSpec, onLine: (s: "stdout" | "stderr", l: string) => void,
      onExit: (code: number | null) => void): Promise<ProcessHandle> {
    if (!spec.remoteHarness) throw new Error("remote launch requires a registered harness");
    const toolManifest = this.jobs.tools.forLaunch(rt);
    await this.call(rt, "launch", { ...spec.remoteHarness, ...(toolManifest && { toolManifest }) });
    void this.readEvents(rt, onLine, onExit);
    return { runtimeId: rt.runtimeId, pid: -1 }; // the worker owns the PID
  }

  private async readEvents(rt: RuntimeHandle, onLine: (s: "stdout" | "stderr", l: string) => void, onExit: (code: number | null) => void) {
    try {
      let cursor = 0;
      for (;;) {
        const received = await this.call(rt, "events", { cursor }, 15_000);
        for (const { stream, line } of received.lines) onLine(stream, line);
        cursor += received.lines.length;
        if (received.exit !== undefined) { onExit(received.exit); return; }
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    } catch (error) {
      onLine("stderr", error instanceof Error ? error.message : String(error));
      onExit(null);
    }
  }

  async sync(rt: RuntimeHandle, baseline: string, preserveReport = false) {
    const result = await this.call(rt, "collect", { includeReport: preserveReport }, 180_000);
    checkPatch(result.patch, true);
    if (result.blockedPath) throw new Error("runner staged platform-private state");
    await checkedGit(rt.workspacePath, "reset", "--hard", baseline);
    await applyTransportPatch(rt.workspacePath, result.patch, true);
    if (preserveReport && result.report !== undefined) {
      if (typeof result.report !== "string" || Buffer.byteLength(result.report) > 256_000) throw new Error("invalid remote report");
      writeFileSync(join(rt.workspacePath, ".devstudio", "findings.json"), result.report);
    }
  }

  async writeInput(rt: RuntimeHandle, text: string | null) { await this.call(rt, "input", { text }); }
  async steer(rt: RuntimeHandle, instruction: string) { await this.call(rt, "steer", { instruction }); }
  inspect(rt: RuntimeHandle): Promise<RuntimeStatus> { return this.call(rt, "inspect", null); }
  async checkpoint(rt: RuntimeHandle): Promise<CheckpointRef> {
    const result = await this.call(rt, "collect", null, 180_000);
    if (result.blockedPath) throw new Error("runner staged platform-private state");
    checkPatch(result.patch, true);
    return { checkpointId: newId("CKPT"), artifact: this.artifacts.put(result.patch, "text/x-diff") };
  }
  async terminate(rt: RuntimeHandle) {
    this.jobs.tools.closeRuntime(rt.runtimeId);
    await this.call(rt, "terminate", null);
  }
  async release(rt: RuntimeHandle) {
    this.jobs.tools.closeRuntime(rt.runtimeId);
    try { await this.call(rt, "release", null, 10_000); }
    finally { this.jobs.unbind(rt.runtimeId); }
  }
}
