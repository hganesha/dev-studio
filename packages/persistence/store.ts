import { databaseProfile, type PostgresPersistence } from "./postgres.ts";
import { resolve } from "node:path";
import { DATA_DIR, readJson, writeJsonAtomic } from "../common/fsutil.ts";
import type {
  Repository, RepositoryProfile, RepositorySnapshot, RepositoryKnowledge, Initiative, ExecutionPlan, ExecutionAttempt, EnvironmentRecord,
  EnvironmentLease, RunnerRegistration, ChangeSet, IntegrationBatch, DeliveryRecord, DeliveryGroup, WorkPackageState, PortableCheckpoint, ModelTierTable, RunEnvironment,
  StudioWorkspace, Project, ScopedSettingsRecord,
  GitHubAppConnection, GitHubInstallationRecord, RepositoryBinding, GitHubOperation,
  ModelConnection, ExecutionProfile, // wave2-B2
  GitHubWebhookDelivery, GitHubCiRecord, GitHubPullRequestRecord, // wave2-B1
  ToolRequestRecord, ToolConnection, // wave3-B2
  GitHubMergeAuthorization, GitHubMergeOperation, // wave3-B1
} from "../contracts/index.ts";
import { DEFAULT_PROJECT_ID, DEFAULT_STUDIO_WORKSPACE_ID } from "../contracts/index.ts";

/**
 * Operational persistence (§38) — local edition.
 * A durable, atomically-written document store with the same collection boundaries as the
 * enterprise PostgreSQL schema. Every mutation is flushed before the call returns, which is what
 * allows controller-restart recovery (§48).
 */
export interface OperationalState {
  repositories: Record<string, Repository>;
  profiles: Record<string, RepositoryProfile>;
  snapshots: Record<string, RepositorySnapshot>;
  repositoryKnowledge: Record<string, RepositoryKnowledge>;
  initiatives: Record<string, Initiative>;
  plans: Record<string, ExecutionPlan>;
  packageStates: Record<string, { state: WorkPackageState; planId: string; history: { at: string; to: WorkPackageState; note?: string }[] }>;
  executions: Record<string, ExecutionAttempt>;
  environments: Record<string, EnvironmentRecord>;
  leases: Record<string, EnvironmentLease>;
  fencing: Record<string, number>;
  runners: Record<string, RunnerRegistration>;
  changeSets: Record<string, ChangeSet>;
  checkpoints: Record<string, PortableCheckpoint>;
  batches: Record<string, IntegrationBatch>;
  deliveries: Record<string, DeliveryRecord>;
  deliveryGroups: Record<string, DeliveryGroup>;
  idempotency: Record<string, string>;
  // wave1-B5: GitHub App connections, their installations, repository bindings and the outbound write journal. No secrets here.
  githubApps: Record<string, GitHubAppConnection>;
  githubInstallations: Record<string, GitHubInstallationRecord>;
  repositoryBindings: Record<string, RepositoryBinding>;
  githubOperations: Record<string, GitHubOperation>;
  // wave2-B1: the signed webhook inbox (by delivery ID), CI and review state by repository and exact head, tracked pull requests
  githubWebhookInbox: Record<string, GitHubWebhookDelivery>;
  githubCi: Record<string, GitHubCiRecord>;
  githubPullRequests: Record<string, GitHubPullRequestRecord>;
  // wave3-B1: approvers' merge authorizations (by ID) and the merge write journal (by idempotency key)
  githubMergeAuthorizations: Record<string, GitHubMergeAuthorization>;
  githubMerges: Record<string, GitHubMergeOperation>;
  /**
   * Server-side settings a person changes in Settings. `modelTiers` holds only what differs from the default table.
   * `environments` are the named places work runs (with their model-tier defaults); `runnerModelTiers` are a runner's own
   * defaults, kept here because a runner's registration is replaced each time its daemon registers. Secrets are never here:
   * they live encrypted in `secrets.json` (packages/persistence/secrets.ts).
   */
  settings: { runnerCredentials?: Record<string, import("../contracts/runner-credentials.ts").RunnerCredentials>;
    personalGitHubAccount?: string; modelTiers?: ModelTierTable; environments?: Record<string, RunEnvironment>; runnerModelTiers?: Record<string, ModelTierTable>;
    /**
     * Installation-scope defaults for the scoped settings (apps/control-plane/src/scope.ts). The installation's model tier
     * table stays in `modelTiers` above; this record holds the other keys, the installation's policy locks and the revision
     * that guards every installation-scope write, `modelTiers` included.
     */
    installation?: ScopedSettingsRecord };
  /** Studio workspaces (control-plane scope; not an execution checkout) and the projects inside them. */
  studioWorkspaces: Record<string, StudioWorkspace>;
  projects: Record<string, Project>;
  /** Repository-scope defaults, kept apart from the repository record so registration never touches them. */
  repositorySettings: Record<string, ScopedSettingsRecord>;
  // wave2-B2: model connections (no secrets here; keys live in secrets.json) and execution profiles, per Studio workspace
  modelConnections: Record<string, ModelConnection>;
  executionProfiles: Record<string, ExecutionProfile>;
  // wave3-B2: the request tools' journal (one record per attempt, tool and idempotency key) and workspace tool connections
  toolRequests: Record<string, ToolRequestRecord>;
  toolConnections: Record<string, ToolConnection>;
  meta:{ createdAt: string; restarts: number; lastStart?: string };
}

const empty = (): OperationalState => ({
  repositories: {}, profiles: {}, snapshots: {}, repositoryKnowledge: {}, initiatives: {}, plans: {}, packageStates: {}, executions: {}, environments: {},
  leases: {}, fencing: {}, runners: {}, changeSets: {}, checkpoints: {}, batches: {}, deliveries: {}, deliveryGroups: {}, idempotency: {}, settings: {},
  studioWorkspaces: {}, projects: {}, repositorySettings: {},
  githubApps: {}, githubInstallations: {}, repositoryBindings: {}, githubOperations: {},
  modelConnections: {}, executionProfiles: {}, // wave2-B2
  githubWebhookInbox: {}, githubCi: {}, githubPullRequests: {}, // wave2-B1
  toolRequests: {}, toolConnections: {}, // wave3-B2
  githubMergeAuthorizations: {}, githubMerges: {}, // wave3-B1
  meta: { createdAt: new Date().toISOString(), restarts: 0 },
});

export function packageKey(planId: string, packageId: string) {
  return JSON.stringify([planId, packageId]);
}

export function refreshInitiativeDelivery(state: OperationalState, planId: string) {
  const plan = state.plans[planId];
  const initiative = state.initiatives[plan.initiativeId];
  if (initiative?.planId === planId && plan.packages.every(w => state.packageStates[packageKey(planId, w.metadata.id)]?.state === "Delivered")) {
    initiative.status = "delivered";
  } else if (initiative?.planId === planId && initiative.status === "delivered") {
    initiative.status = "approved"; // a delivery was undone: the task is no longer finished
  }
}

/**
 * Puts records made before Studio scopes existed into one workspace and one project, both "default" (wave 1, B2). Creating
 * the default project adopts every repository a person registered, in registration order. Initiatives are not rewritten:
 * one without a `projectId` resolves to the default project wherever it is read, so approved plans and their digests stay
 * exactly as they were. Returns whether anything was added.
 */
export function migrateScopes(state: OperationalState, at = new Date().toISOString()): boolean {
  let changed = false;
  state.studioWorkspaces ??= {};
  state.projects ??= {};
  state.repositorySettings ??= {};
  if (!state.studioWorkspaces[DEFAULT_STUDIO_WORKSPACE_ID]) {
    state.studioWorkspaces[DEFAULT_STUDIO_WORKSPACE_ID] = { id: DEFAULT_STUDIO_WORKSPACE_ID, name: "Default workspace", createdAt: at, createdBy: "migration",
      settings: { defaults: {}, revision: 0 } };
    changed = true;
  }
  if (!state.projects[DEFAULT_PROJECT_ID]) {
    const repositoryIds = Object.values(state.repositories).filter(r => !r.internal)
      .sort((a, b) => a.registeredAt.localeCompare(b.registeredAt)).map(r => r.id);
    state.projects[DEFAULT_PROJECT_ID] = { id: DEFAULT_PROJECT_ID, studioWorkspaceId: DEFAULT_STUDIO_WORKSPACE_ID, name: "Default project", repositoryIds,
      createdAt: at, createdBy: "migration", revision: 1, settings: { defaults: {}, revision: 0 } };
    changed = true;
  }
  return changed;
}

export class OperationalStore {
  readonly path: string;
  state: OperationalState;
  constructor(dir = DATA_DIR, readonly database?: PostgresPersistence) {
    if (!database && databaseProfile(dir)) throw Error("This profile requires PostgreSQL.");
    this.path = resolve(dir, "operational.json");
    this.state = { ...empty(), ...(database?.initial.state ?? readJson<Partial<OperationalState>>(this.path, {})) } as OperationalState;
    for (const [key, value] of Object.entries(this.state.packageStates)) {
      if (!key.startsWith("[")) {
        this.state.packageStates[packageKey(value.planId, key)] ??= value;
        delete this.state.packageStates[key];
      }
    }
    migrateScopes(this.state);
  }
  flush() {
    if (this.database) this.database.save(this.state);
    else writeJsonAtomic(this.path, this.state);
  }
  mutate<T>(fn: (s: OperationalState) => T): T { const r = fn(this.state); this.flush(); return r; }

  /** Idempotency guard (§30.3): returns the existing result id if the key was already processed. */
  once(key: string, create: () => string): { id: string; created: boolean } {
    const existing = this.state.idempotency[key];
    if (existing) return { id: existing, created: false };
    const id = create();
    this.mutate((s) => { s.idempotency[key] = id; });
    return { id, created: true };
  }
}
