import { randomUUID } from "node:crypto";
import type { ExecResult } from "../common/fsutil.ts";
import type {
  AgentContextBundle, EnforcementReport, ExecutionPolicy, HarnessId, HarnessIntegrationId, HydrationBundle, HydrationResult, LaunchDescriptor, RunnerRegistration,
  PhysicalRuntimePlan, PreflightResult, ProvisionOptions, ResourceBinding, RuntimeStatus,
} from "../contracts/index.ts";

export const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
export const MAX_PATCH_BYTES = 8 * 1024 * 1024;
export const RPC_BODY_LIMIT = 32 * 1024 * 1024;
export const RUNNER_LOSS_MS = 45_000;
export const RUNNER_JOB_VERSION = 2;

export interface WorkspaceTransfer { bundle: string; head: string; patch: string }
export interface RemoteRuntimeInfo {
  workdir?: string;
  imageId?: string;
  serviceImageIds?: Record<string, string>;
  bindings?: ResourceBinding[];
}
export interface RemotePreflight {
  auth: { ok: boolean; detail: string };
  version?: string;
  preflight: PreflightResult;
  interactive?: boolean;
  integrationId?: HarnessIntegrationId;
}
export interface OutputLine { stream: "stdout" | "stderr"; line: string }
export interface JobOperations {
  provision: { input: { plan: PhysicalRuntimePlan; source: WorkspaceTransfer; options?: ProvisionOptions }; output: RemoteRuntimeInfo };
  enforce: { input: { policy: ExecutionPolicy }; output: EnforcementReport };
  hydrate: { input: HydrationBundle; output: HydrationResult };
  probeIntegrations: { input: { harness: HarnessId }; output: NonNullable<RunnerRegistration["integrationProbes"]> };
  preflight: { input: { harness: HarnessId; launchDescriptor?: LaunchDescriptor }; output: RemotePreflight };
  launch: { input: { harness: HarnessId; context: AgentContextBundle; launchDescriptor?: LaunchDescriptor }; output: null };
  events: { input: { cursor: number }; output: { lines: OutputLine[]; exit?: number | null } };
  /**
   * `secrets`: environment variables for this one command, filled by the controller with the runner's own environment and
   * runner secrets that opt in to runners (SecretKind.runnerEnv). The runner keeps them for the command only and scrubs
   * their values from the output it returns.
   */
  command: { input: { command: string; timeoutMs: number; secrets?: Record<string, string> }; output: ExecResult };
  input: { input: { text: string | null }; output: null };
  inspect: { input: null; output: RuntimeStatus };
  collect: { input: { includeReport: boolean } | null; output: { patch: string; report?: string; blockedPath?: boolean } };
  steer: { input: { instruction: string }; output: null };
  terminate: { input: null; output: null };
  release: { input: null; output: null };
}
export type Operation = keyof JobOperations;
export type RunnerJob = {
  [K in Operation]: { v?: number; id: string; runtimeId: string; operation: K; input: JobOperations[K]["input"]; deadline: number }
}[Operation];
export type JobResult = { ok: true; value: unknown } | { ok: false; error: string };

interface Pending {
  runnerId: string;
  command: RunnerJob;
  claimed: boolean;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

/** Pending RPCs belong to one controller epoch. Engine restart reconciliation handles interrupted executions. */
export class RunnerJobs {
  readonly epoch = randomUUID();
  private pending = new Map<string, Pending>();
  private active = new Map<string, number>();

  available(runner: string) {
    return Date.now() - (this.active.get(runner) ?? 0) <= RUNNER_LOSS_MS;
  }

  call<K extends Operation>(runnerId: string, runtimeId: string, operation: K, input: JobOperations[K]["input"],
    timeoutMs = 30_000): Promise<JobOperations[K]["output"]> {
    if (!this.available(runnerId)) return Promise.reject(new Error("runner job channel is offline"));
    const id = randomUUID();
    const command = { id, runtimeId, operation, input, deadline: Date.now() + timeoutMs } as RunnerJob;
    const needsDescriptorSupport = command.operation === "probeIntegrations" ||
      ((command.operation === "launch" || command.operation === "preflight") && command.input.launchDescriptor !== undefined);
    command.v = needsDescriptorSupport ? RUNNER_JOB_VERSION : 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`runner did not complete ${operation} before its deadline`));
      }, timeoutMs);
      this.pending.set(id, { runnerId, command, claimed: false, resolve, reject, timer });
    });
  }

  claim(runnerId: string, epoch?: string, supportedVersion = 1) {
    this.active.set(runnerId, Date.now());
    if (epoch !== this.epoch) return { epoch: this.epoch, job: null };
    const pending = [...this.pending.values()].find(entry => entry.runnerId === runnerId && !entry.claimed);
    if (!pending) return { epoch: this.epoch, job: null };
    if ((pending.command.v ?? 1) > (Number.isSafeInteger(supportedVersion) ? supportedVersion : 1)) {
      clearTimeout(pending.timer);
      this.pending.delete(pending.command.id);
      pending.reject(new Error("runner does not support launch descriptors (runner job protocol v2 required)"));
      return { epoch: this.epoch, job: null };
    }
    pending.claimed = true;
    return { epoch: this.epoch, job: pending.command };
  }

  complete(runnerId: string, id: string, epoch: string, result: JobResult) {
    if (epoch !== this.epoch) return false;
    const pending = this.pending.get(id);
    if (!pending || !pending.claimed || pending.runnerId !== runnerId) return false;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    if (result.ok) pending.resolve(result.value);
    else pending.reject(new Error(`runner ${pending.command.operation}: ${String(result.error).slice(0, 1000)}`));
    return true;
  }
}
