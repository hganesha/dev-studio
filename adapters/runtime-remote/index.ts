import type { RuntimeAdapter, RuntimeCapabilities, RuntimeHandle, EnforcementReport, HydrationResult, ProcessHandle, RuntimeStatus, CheckpointRef } from "../../packages/contracts/index.ts";

/**
 * Remote runtime boundary (INFRA-03/04). Runner registration advertises inventory and liveness.
 * Remote job transport is still required before this adapter can execute a work package.
 */
export class RemoteRuntimeAdapter implements RuntimeAdapter {
  constructor(readonly kind: "vmss-docker" | "dedicated-vm" | "remote" | "kubernetes") {}
  private gap(): never { throw new Error(`${this.kind}: no live runner daemon transport configured for job execution`); }
  async discover(): Promise<RuntimeCapabilities> { return { runtime: this.kind, available: false, reason: "remote job execution transport is unavailable", isolation: ["vm", "container"], platform: { os: "linux", architecture: "amd64" } }; }
  async provision(): Promise<RuntimeHandle> { this.gap(); }
  async enforce(): Promise<EnforcementReport> { this.gap(); }
  async hydrate(): Promise<HydrationResult> { this.gap(); }
  async launch(): Promise<ProcessHandle> { this.gap(); }
  async inspect(): Promise<RuntimeStatus> { return { alive: false, detail: "remote runtime not connected" }; }
  async checkpoint(): Promise<CheckpointRef> { this.gap(); }
  async terminate(): Promise<void> { /* nothing owned */ }
  async release(): Promise<void> { /* nothing owned */ }
}
