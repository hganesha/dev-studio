import type { JobJournal } from "../persistence/postgres.ts";
import { RunnerToolChannels, type JobToolManifest } from "./tools.ts";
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
const TOOL_JOB_VERSION = 3;
export const RUNNER_JOB_VERSION = 4;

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
  checkCredential: { input: { agent: import("../contracts/runner-credentials.ts").CredentialAgent; source: string }; output: { ok: boolean } };
  preflight: { input: { harness: HarnessId; launchDescriptor?: LaunchDescriptor; credentialSource?: string }; output: RemotePreflight };
  prepareTools: { input: JobToolManifest; output: { ok: true } };
  launch: { input: { harness: HarnessId; context: AgentContextBundle; launchDescriptor?: LaunchDescriptor; toolManifest?: JobToolManifest }; output: null };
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
  journal?: JobJournal;
  readonly epoch = randomUUID();
  private pending = new Map<string, Pending>();
  readonly tools = new RunnerToolChannels(this);
  private active = new Map<string, { lastClaim: number; version: number; timeout: NodeJS.Timeout }>();
  onLost?: (runnerId: string) => void;

  /** Check on access as well as on the timer: a delayed callback must never revive a lost channel. */
  expire(runnerId: string, now = Date.now()) {
    const state = this.active.get(runnerId);
    if (!state || now - state.lastClaim < RUNNER_LOSS_MS) return;
    clearTimeout(state.timeout);
    this.active.delete(runnerId);
    this.tools.closeRunner(runnerId);
    for (const [id, pending] of this.pending) {
      if (pending.runnerId !== runnerId) continue;
      if (pending.claimed) this.journal?.finish(this.epoch, runnerId, id, "abandoned");
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new Error("runner job channel was lost"));
    }
    this.onLost?.(runnerId);
  }

  supportsStudioTools(runnerId: string) {
    return this.available(runnerId) && this.active.get(runnerId)!.version >= TOOL_JOB_VERSION;
  }

  available(runner: string) {
    this.expire(runner);
    return this.active.has(runner);
  }

  call<K extends Operation>(runnerId: string, runtimeId: string, operation: K, input: JobOperations[K]["input"],
    timeoutMs = 30_000, id = randomUUID()): Promise<JobOperations[K]["output"]> {
    if (!this.available(runnerId)) return Promise.reject(new Error("runner job channel is offline"));
    const command = { id, runtimeId, operation, input, deadline: Date.now() + timeoutMs } as RunnerJob;
    const needsDescriptorSupport = command.operation === "probeIntegrations" ||
      ((command.operation === "launch" || command.operation === "preflight") && command.input.launchDescriptor !== undefined);
    const needsRelay = command.operation === "prepareTools" || command.operation === "launch" && command.input.toolManifest;
    const needsCredential = command.operation === "checkCredential" || command.operation === "preflight" && command.input.credentialSource !== undefined;
    command.v = needsCredential ? RUNNER_JOB_VERSION : needsRelay ? TOOL_JOB_VERSION : needsDescriptorSupport ? 2 : 1;
    return new Promise((resolve, reject) => {
      if (this.pending.has(id)) return reject(new Error("duplicate pending runner job ID"));
      const timer = setTimeout(() => {
        if (this.pending.get(id)?.claimed) this.journal?.finish(this.epoch, runnerId, id, "abandoned");
        this.pending.delete(id);
        reject(new Error(`runner did not complete ${operation} before its deadline`));
      }, timeoutMs);
      this.pending.set(id, { runnerId, command, claimed: false, resolve, reject, timer });
    });
  }

  claim(runnerId: string, epoch?: string, supportedVersion = 1) {
    this.expire(runnerId);
    const version = Number.isSafeInteger(supportedVersion) ? supportedVersion : 1;
    const previous = this.active.get(runnerId);
    const lastClaim = Date.now();
    const timeout = previous?.timeout.refresh() ?? setTimeout(() => this.expire(runnerId), RUNNER_LOSS_MS + 1).unref();
    this.active.set(runnerId, { lastClaim, version, timeout });
    if (epoch !== this.epoch) return { epoch: this.epoch, job: null };
    const pending = [...this.pending.values()].find(entry => entry.runnerId === runnerId && !entry.claimed);
    if (!pending) return { epoch: this.epoch, job: null };
    if ((pending.command.v ?? 1) > version) {
      clearTimeout(pending.timer);
      this.pending.delete(pending.command.id);
      pending.reject(new Error(pending.command.v === RUNNER_JOB_VERSION ? "upgrade the runner to select or test credentials"
        : pending.command.v === TOOL_JOB_VERSION ? "upgrade the runner to use Studio tools"
        : "runner does not support launch descriptors (runner job protocol v2 required)"));
      return { epoch: this.epoch, job: null };
    }
    if (this.journal && !this.journal.claim(this.epoch, runnerId, pending.command)) {
      clearTimeout(pending.timer);
      this.pending.delete(pending.command.id);
      pending.reject(new Error("runner job was already claimed"));
      return { epoch: this.epoch, job: null };
    }
    pending.claimed = true;
    if (pending.command.operation === "prepareTools" || pending.command.operation === "launch") {
      this.tools.claim(pending.command.runtimeId, pending.command.id, pending.command.operation);
    }
    return { epoch: this.epoch, job: pending.command };
  }

  complete(runnerId: string, id: string, epoch: string, result: JobResult) {
    if (epoch !== this.epoch || !this.available(runnerId)) return false;
    const pending = this.pending.get(id);
    if (!pending || !pending.claimed || pending.runnerId !== runnerId) return false;
    if (this.journal && !this.journal.finish(epoch, runnerId, id, "completed")) return false;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    if (result.ok) pending.resolve(result.value);
    else pending.reject(new Error(`runner ${pending.command.operation}: ${String(result.error).slice(0, 1000)}`));
    return true;
  }
}
