import type { JobJournal } from "../persistence/postgres.ts";
import type { WorkspaceObject, WorkspaceObjects } from "../artifact-store/workspace-objects.ts";
import { granted, PatchUpload, readSource, type ChunkRequest, type RunnerGrants, type TransferScope } from "./objects.ts";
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
export const CREDENTIAL_JOB_VERSION = 4;
export const RUNNER_JOB_VERSION = 5;

export interface WorkspaceTransfer { bundle: string | WorkspaceObject; head: string; patch: string | WorkspaceObject }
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
  scope?: TransferScope;
  upload?: PatchUpload;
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
  private lost = new Set<string>();
  private assignments = new Map<string, TransferScope>();
  constructor(readonly objects?: WorkspaceObjects, private scopeFor?: (executionId: string) => TransferScope | undefined) {}

  bind(runtimeId: string, executionId?: string) {
    const scope = executionId ? this.scopeFor?.(executionId) : { studioWorkspaceId: "default" };
    if (!scope) throw new Error("remote execution has no Studio workspace");
    this.assignments.set(runtimeId, scope);
    return scope.studioWorkspaceId;
  }
  unbind(runtimeId: string) { this.assignments.delete(runtimeId); }

  supportsObjects(runnerId: string) {
    return !!this.objects && this.available(runnerId) && this.active.get(runnerId)!.version >= RUNNER_JOB_VERSION;
  }

  transfer(runnerId: string, jobId: string, epoch: string, input: ChunkRequest, grants: RunnerGrants) {
    const entry = this.pending.get(jobId);
    if (!this.objects || epoch !== this.epoch || !this.available(runnerId) || !entry?.claimed || entry.runnerId !== runnerId ||
        !entry.scope || !granted(entry.scope, grants) || entry.command.v !== RUNNER_JOB_VERSION ||
        Date.now() >= entry.command.deadline) throw new Error("stale or unassigned runner object request");
    const workspace = entry.scope.studioWorkspaceId;
    if (entry.command.operation === "provision") return readSource(this.objects, workspace, entry.command.input.source, input);
    if (entry.command.operation !== "collect") throw new Error("runner job has no object transfer");
    entry.upload ??= new PatchUpload(this.objects, workspace, entry.command.input === null);
    return entry.upload.append(input);
  }

  onLost?: (runnerId: string) => void;

  /** Check on access as well as on the timer: a delayed callback must never revive a lost channel. */
  expire(runnerId: string, now = Date.now()) {
    const state = this.active.get(runnerId);
    if (!state || now - state.lastClaim < RUNNER_LOSS_MS) return;
    clearTimeout(state.timeout);
    this.active.delete(runnerId);
    this.lost.add(runnerId);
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
    const scope = this.assignments.get(runtimeId);
    const needsObjects = command.operation === "provision" &&
      (typeof command.input.source.bundle !== "string" || typeof command.input.source.patch !== "string") ||
      command.operation === "collect" && scope && this.supportsObjects(runnerId);
    command.v = needsObjects ? RUNNER_JOB_VERSION : needsCredential ? CREDENTIAL_JOB_VERSION : needsRelay ? TOOL_JOB_VERSION : needsDescriptorSupport ? 2 : 1;
    return new Promise((resolve, reject) => {
      if (this.pending.has(id)) return reject(new Error("duplicate pending runner job ID"));
      const timer = setTimeout(() => {
        if (this.pending.get(id)?.claimed) this.journal?.finish(this.epoch, runnerId, id, "abandoned");
        this.pending.delete(id);
        reject(new Error(`runner did not complete ${operation} before its deadline`));
      }, timeoutMs);
      this.pending.set(id, { runnerId, command, scope, claimed: false, resolve, reject, timer });
    });
  }

  claim(runnerId: string, epoch?: string, supportedVersion = 1, grants: RunnerGrants = {}) {
    this.expire(runnerId);
    const version = Number.isSafeInteger(supportedVersion) ? supportedVersion : 1;
    const previous = this.active.get(runnerId);
    const lastClaim = Date.now();
    const timeout = previous?.timeout.refresh() ?? setTimeout(() => this.expire(runnerId), RUNNER_LOSS_MS + 1).unref();
    this.active.set(runnerId, { lastClaim, version, timeout });
    if (this.lost.delete(runnerId)) return { epoch: this.epoch, job: null, reset: true };
    if (epoch !== this.epoch) return { epoch: this.epoch, job: null };
    const pending = [...this.pending.values()].find(entry => entry.runnerId === runnerId && !entry.claimed);
    if (!pending) return { epoch: this.epoch, job: null };
    if (pending.scope && !granted(pending.scope, grants)) {
      clearTimeout(pending.timer);
      this.pending.delete(pending.command.id);
      pending.reject(new Error("runner is not enrolled for this workspace and project"));
      return { epoch: this.epoch, job: null };
    }
    if ((pending.command.v ?? 1) > version) {
      clearTimeout(pending.timer);
      this.pending.delete(pending.command.id);
      pending.reject(new Error(pending.command.v === RUNNER_JOB_VERSION ? "upgrade the runner to transfer large workspace objects"
        : pending.command.v === CREDENTIAL_JOB_VERSION ? "upgrade the runner to select or test credentials"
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

  complete(runnerId: string, id: string, epoch: string, result: JobResult, grants: RunnerGrants = {}) {
    if (epoch !== this.epoch || !this.available(runnerId)) return false;
    const pending = this.pending.get(id);
    if (!pending || !pending.claimed || pending.runnerId !== runnerId || pending.command.deadline <= Date.now() ||
        pending.scope && !granted(pending.scope, grants)) return false;
    if (result.ok && pending.command.operation === "collect") {
      const collected = result.value as { patch?: string | WorkspaceObject } | null;
      try {
        if (!collected || !("patch" in collected)) throw new Error("missing runner patch");
        if (typeof collected.patch === "string") {
          if (Buffer.byteLength(collected.patch) > MAX_PATCH_BYTES) throw new Error("inline runner patch exceeds 8 MiB");
        } else {
          if (!pending.upload || !collected.patch) throw new Error("unassigned runner patch object");
          result = { ok: true, value: { ...collected, patch: pending.upload.resolve(collected.patch) } };
        }
      } catch (error) {
        result = { ok: false, error: error instanceof Error ? error.message : "invalid runner patch" };
      }
    }
    if (this.journal && !this.journal.finish(epoch, runnerId, id, "completed")) return false;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    if (result.ok) pending.resolve(result.value);
    else pending.reject(new Error(`runner ${pending.command.operation}: ${String(result.error).slice(0, 1000)}`));
    return true;
  }
}
