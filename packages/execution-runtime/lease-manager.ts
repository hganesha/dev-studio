import type { EnvironmentLease, ResourceBinding, CredentialBinding } from "../contracts/index.ts";
import { newId, nowIso } from "../common/canonical.ts";
import type { OperationalStore } from "../persistence/store.ts";

export class LeaseError extends Error {}

/**
 * Environment leases with fencing tokens (§22, RUN-07).
 * Fencing tokens are monotonically increasing per resource key and persisted, so a superseded holder
 * (e.g. a zombie attempt that survived a controller restart) is rejected on every authorized write.
 */
export class LeaseManager {
  constructor(private store: OperationalStore, private defaultTtlMs = 15 * 60_000) {}

  acquire(a: { executionId: string; resourceKey: string; environmentDigest: string; environmentRevision: number; runnerId: string; runtimeId: string; workspaceId: string; resourceBindings?: ResourceBinding[]; credentialBindings?: CredentialBinding[]; readinessEvidenceRef?: string; ttlMs?: number }): EnvironmentLease {
    return this.store.mutate((s) => {
      for (const l of Object.values(s.leases)) if (l.workspaceId === a.workspaceId && l.status === "active") { l.status = "superseded"; }
      const token = (s.fencing[a.resourceKey] ?? 0) + 1;
      s.fencing[a.resourceKey] = token;
      const lease: EnvironmentLease = {
        leaseId: newId("LEASE"), executionId: a.executionId, fencingToken: token, environmentDigest: a.environmentDigest, environmentRevision: a.environmentRevision,
        runnerId: a.runnerId, runtimeId: a.runtimeId, workspaceId: a.workspaceId, resourceBindings: a.resourceBindings ?? [], credentialBindings: a.credentialBindings ?? [],
        issuedAt: nowIso(), expiresAt: new Date(Date.now() + (a.ttlMs ?? this.defaultTtlMs)).toISOString(), readinessEvidenceRef: a.readinessEvidenceRef ?? "", status: "active",
      };
      s.leases[lease.leaseId] = lease;
      (lease as any).resourceKey = a.resourceKey;
      return lease;
    });
  }

  /** Renewal requires the active execution identity (§22). */
  renew(leaseId: string, executionId: string, ttlMs = this.defaultTtlMs): EnvironmentLease {
    return this.store.mutate((s) => {
      const l = s.leases[leaseId];
      if (!l) throw new LeaseError("unknown lease");
      if (l.executionId !== executionId) throw new LeaseError("renewal identity mismatch");
      if (l.status !== "active" || Date.parse(l.expiresAt) < Date.now()) { l.status = l.status === "active" ? "expired" : l.status; throw new LeaseError(`lease ${l.status}`); }
      const ex = s.executions[executionId];
      if (ex && !["Provisioning", "Running", "Checkpointing", "Verifying"].includes(ex.state)) throw new LeaseError(`execution not active (${ex.state})`);
      l.expiresAt = new Date(Date.now() + ttlMs).toISOString();
      return l;
    });
  }

  /** Guard for authorized writes / privileged operations. */
  assertValid(leaseId: string, fencingToken: number) {
    const l = this.store.state.leases[leaseId];
    if (!l) throw new LeaseError("unknown lease");
    const key = (l as any).resourceKey ?? l.workspaceId;
    if (fencingToken < (this.store.state.fencing[key] ?? 0)) throw new LeaseError(`fencing token ${fencingToken} superseded by ${this.store.state.fencing[key]}`);
    if (l.fencingToken !== fencingToken) throw new LeaseError("lease fencing token mismatch");
    if (l.status !== "active") throw new LeaseError(`lease ${l.status}`);
    if (Date.parse(l.expiresAt) < Date.now()) { this.store.mutate(() => { l.status = "expired"; }); throw new LeaseError("lease expired"); }
    return l;
  }

  release(leaseId: string) { this.store.mutate((s) => { const l = s.leases[leaseId]; if (l && l.status === "active") l.status = "released"; }); }
  sweep(): EnvironmentLease[] {
    const expired: EnvironmentLease[] = [];
    this.store.mutate((s) => { for (const l of Object.values(s.leases)) if (l.status === "active" && Date.parse(l.expiresAt) < Date.now()) { l.status = "expired"; expired.push(l); } });
    return expired;
  }
}
