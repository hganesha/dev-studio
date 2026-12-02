import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentContextBundle, CheckpointRef, EnforcementReport, ExecutionPolicy, HarnessId, HydrationBundle,
  HydrationResult, LaunchSpec, PhysicalRuntimePlan, ProcessHandle, ProvisionOptions, RuntimeAdapter,
  RuntimeCapabilities, RuntimeHandle, RuntimeStatus,
} from "../../packages/contracts/index.ts";
import { checkedGit } from "../../packages/common/fsutil.ts";
import { newId } from "../../packages/common/canonical.ts";
import type { ArtifactStore } from "../../packages/artifact-store/cas.ts";
import { RunnerJobs, type JobOperations, type Operation } from "../../packages/runner-transport/jobs.ts";
import { applyTransportPatch, checkPatch, exportWorkspace } from "../../packages/runner-transport/workspace.ts";

export class PullRuntimeAdapter implements RuntimeAdapter {
  readonly kind = "remote" as const;
  constructor(private jobs: RunnerJobs, private artifacts: ArtifactStore) {}

  async discover(): Promise<RuntimeCapabilities> {
    return { runtime: "remote", available: true, isolation: ["runner-authenticated-pull", "private-workspace"], platform: { os: "linux", architecture: "amd64" } };
  }

  private call<K extends Operation>(rt: RuntimeHandle, operation: K, input: JobOperations[K]["input"], timeout?: number) {
    if (!rt.runnerId) throw new Error("remote runtime is missing its runner identity");
    return this.jobs.call(rt.runnerId, rt.runtimeId, operation, input, timeout);
  }

  async provision(plan: PhysicalRuntimePlan, workspacePath: string, options?: ProvisionOptions): Promise<RuntimeHandle> {
    const runtime: RuntimeHandle = {
      runtime: "remote", runtimeId: newId("RJOB"), runnerId: plan.runnerId, executionRuntime: plan.runtime, workspacePath,
      readOnlySource: options?.readOnlySource, env: {},
      runCommand: (command, timeout = 600_000) => this.call(runtime, "command", { command, timeoutMs: timeout }, timeout + 10_000),
    };
    try {
      const source = await exportWorkspace(workspacePath);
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

  preflight(rt: RuntimeHandle, harness: HarnessId) { return this.call(rt, "preflight", { harness }); }

  async launch(rt: RuntimeHandle, spec: LaunchSpec, onLine: (s: "stdout" | "stderr", l: string) => void,
      onExit: (code: number | null) => void): Promise<ProcessHandle> {
    if (!spec.remoteHarness) throw new Error("remote launch requires a registered harness");
    await this.call(rt, "launch", spec.remoteHarness);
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
    const result = await this.call(rt, "collect", null);
    checkPatch(result.patch);
    if (result.blockedPath) throw new Error("runner staged platform-private state");
    await checkedGit(rt.workspacePath, "reset", "--hard", baseline);
    await applyTransportPatch(rt.workspacePath, result.patch);
    if (preserveReport && result.report !== undefined) {
      if (typeof result.report !== "string" || Buffer.byteLength(result.report) > 256_000) throw new Error("invalid remote report");
      writeFileSync(join(rt.workspacePath, ".devstudio", "findings.json"), result.report);
    }
  }

  async writeInput(rt: RuntimeHandle, text: string | null) { await this.call(rt, "input", { text }); }
  async steer(rt: RuntimeHandle, instruction: string) { await this.call(rt, "steer", { instruction }); }
  inspect(rt: RuntimeHandle): Promise<RuntimeStatus> { return this.call(rt, "inspect", null); }
  async checkpoint(rt: RuntimeHandle): Promise<CheckpointRef> {
    const result = await this.call(rt, "collect", null);
    checkPatch(result.patch);
    return { checkpointId: newId("CKPT"), artifact: this.artifacts.put(result.patch, "text/x-diff") };
  }
  async terminate(rt: RuntimeHandle) { await this.call(rt, "terminate", null); }
  async release(rt: RuntimeHandle) { await this.call(rt, "release", null, 10_000); }
}
