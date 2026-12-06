import { BridgeSkillCommands } from "../../adapters/harness-acp/skill-commands.ts"; // wave3-A
import { attachStudioTools } from "../../adapters/harness-common/studio-tools.ts"; // wave3-A
import { compileToolManifest } from "../studio-tools/registry.ts";
import { openStudioTools, type ToolBinding } from "../studio-tools/broker.ts";
import { connectionBlockers, reconcileToolRequests, type ToolRequestServices } from "../studio-tools/handlers.ts"; // wave3-B2
import { CodexSkillBindings } from "../../adapters/harness-codex/bindings.ts"; // wave2-A
import { supportsCodexBindings } from "../skills/discovery.ts"; // wave2-A
import { credentialGuard, launchSecrets, MODEL_BROKER_INTEGRATIONS } from "../../adapters/harness-common/credentials.ts";
// wave1-A: resolve integrations against the runtime that will execute the descriptor.
import { isAcpIntegration, resolveHarnessAdapter, selectIntegration, type HarnessRegistry } from "../../adapters/harness-common/registry.ts";
import { AGENT_CANCELLED_TURN } from "../../adapters/harness-common/base.ts";
import { probeHarnessIntegrations } from "../runner-transport/integration-probes.ts";
import { PullRuntimeAdapter } from "../../adapters/runtime-remote/transport.ts";
import { packageKey, refreshInitiativeDelivery } from "../persistence/store.ts";
import { git, STAGE_ALL } from "../common/fsutil.ts";
import { repositoryDirectories } from "../common/names.ts";
import { buildComposite, inSharedWorkspace, movableChecks, splitComposite, type CompositeMember } from "../workspace-manager/composite.ts";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
  ExecutionAttempt, ExecutionPlan, Initiative, WorkPackage, WorkPackageState, EnvironmentRecord, EnvironmentState, HarnessId, RuntimeHandle, SessionHandle,
  RuntimeAdapter, CodingHarnessAdapter, EnvironmentLease, PortableCheckpoint, ChangeSet, ExecutionEvidence, ExecutionRequest, RuntimeKind, AgentEvent,
  AgentInteraction, AgentInteractionResponse, RepositorySnapshot, RepositoryProfile, Repository, ComplexityLevel,
} from "../contracts/index.ts";
import { newId, nowIso, digestOf } from "../common/canonical.ts";
import type { OperationalStore } from "../persistence/store.ts";
import type { EventLedger } from "../evidence-ledger/ledger.ts";
import type { ArtifactStore } from "../artifact-store/cas.ts";
import type { EnvironmentFactory, EnvironmentRequest } from "../environment-factory/index.ts";
import { runReadinessProbes } from "../environment-factory/readiness-engine.ts";
import { expandEnvironment } from "../environment-factory/expansion-controller.ts";
import type { LeaseManager } from "../execution-runtime/lease-manager.ts";
import type { WorkspaceManager } from "../workspace-manager/workspace.ts";
import { scanRepository } from "../repository-intelligence/scanner.ts";
import { compileContext } from "../context-compiler/compile.ts";
import { renderDispatchBrief, type PromptResolver, type RetryNoteInput } from "../prompts/index.ts";
import type { ModelTierTable } from "../contracts/index.ts"; // wave1-B
import type { HarnessIntegrationId, HarnessSettings, ModelBrokerGrant, PlanExecutionProfile, ReadinessResult, SettingScope, SteeringMode } from "../contracts/index.ts"; // wave2-B2, wave2-B3, model-broker
import { APPROVAL_EXPIRED_REASON, DEFAULT_APPROVAL_TIMEOUT_MINUTES } from "../contracts/index.ts"; // wave3-B4
import { withProfileTiers } from "../planning-engine/model-tiers.ts"; // wave2-B2
import { validateScope, verifyAcceptance } from "../verification-engine/verify.ts";
import { capturePreview } from "../verification-engine/preview.ts";
import type { VerifyContext } from "../verification-engine/workflows.ts";
import type { VerifyTree } from "../verification-engine/runtime.ts";
import { isContractGate, requiredContracts } from "../dependency-scheduler/contracts.ts";
import { evaluateReadiness } from "../dependency-scheduler/scheduler.ts";
import { approvedPlanDigest, type PiSupervisor } from "../planning-engine/supervisor.ts";
import { isComplexity, resolveTierAt, retryDecision, type TierLayer } from "../planning-engine/model-tiers.ts";
import { environmentFor } from "../environment-factory/run-environments.ts";
import { assertEnv, wpTransitionAllowed, EXEC_TERMINAL, TransitionError } from "./state-machines.ts";
import { hasBundledSkills, integrationFor, lockDigestHolds, SkillAttempt } from "../skills/index.ts"; // wave1-B3

interface Live { build?: AbortController; closingTools?: Promise<void>; toolChannel?: Awaited<ReturnType<typeof openStudioTools>>; harness: CodingHarnessAdapter & { authStatus(runtime?: RuntimeHandle): { ok: boolean; detail: string } }; session?: SessionHandle; runtime?: RuntimeHandle; runtimeAdapter?: RuntimeAdapter; lease?: EnvironmentLease; timers: NodeJS.Timeout[]; cancelled?: boolean; envRequest?: EnvironmentRequest }

export interface EngineDeps {
  admitExecution?: (initiativeId: string) => void;
  managedPool?: import("../managed-runtime/controller.ts").ManagedRuntime;
  workspaceOfTask?: (task: Initiative) => string;
  store: OperationalStore; ledger: EventLedger; artifacts: ArtifactStore; factory: EnvironmentFactory; leases: LeaseManager; workspaces: WorkspaceManager;
  hosted?: boolean;
  harnesses: HarnessRegistry; runtimes: Partial<Record<RuntimeKind, RuntimeAdapter>>;
  verifyTree: VerifyTree;
  supervisor: PiSupervisor; runnerInventory: () => import("../contracts/index.ts").RunnerRegistration[]; localRunnerId: () => string; isLocalRunner: (id: string) => boolean;
  /** Prompt revisions (the Studio overlay); the seeds in git when absent. */
  prompts?: PromptResolver;
  // wave1-B: the tier table a task inherits from its repository, project and Studio workspace (apps/control-plane/src/scope.ts)
  scopedTiers?: (initiativeId: string) => { table: ModelTierTable; locked?: boolean;
    sourceOf(harness: HarnessId, level: ComplexityLevel): { source: "repository" | "project" | "workspace"; id: string } | undefined } | undefined;
  // wave2-B3: a task's effective `harnessIntegrations` entry for one harness, over the YAML seed, and the scope that chose it
  harnessIntegrations?: (initiativeId: string, harness: HarnessId) => { settings: HarnessSettings; source: SettingScope; sourceId?: string;
    /** set when a policy lock pins harnessIntegrations; a pinned profile may then only name an integration the lock allows */
    lock?: { scope: SettingScope; reason: string } } | undefined;
  // wave2-B2: whether a plan's pinned execution profile can run now (its model connection), the hosts its Docker egress may
  // reach, and the preflight line that says whose key signs its model requests (apps/control-plane/src/model-connections.ts)
  prepareCredential?: (runtime: RuntimeHandle, runnerId: string, agent: HarnessId, task: Initiative, profileConnection?: string) => string | undefined;
  modelRoute?: { check(pinned: PlanExecutionProfile): { hosts?: string[]; blocked?: string };
    preflight(pinned: PlanExecutionProfile, runtime: string, integrationId: HarnessIntegrationId, brokered?: boolean, selectedKey?: boolean): ReadinessResult;
    /** model-broker: the connection's route and key for Studio's model proxy; handed to the Docker runtime in memory only */
    broker?(pinned: PlanExecutionProfile): ModelBrokerGrant | undefined };
  // wave3-B4: minutes a task's permission requests wait for an answer (the scoped `approvalTimeoutMinutes`); 30 when absent
  approvalTimeoutMinutes?: (initiativeId: string) => number | undefined;
}

/**
 * Persistent lightweight workflow executor (ORC-06) — the local stand-in for Temporal.
 * Every state change is flushed to the operational store before side effects proceed; every external
 * operation carries an idempotency key; a retry never creates a duplicate attempt, environment or commit.
 */
export class WorkflowEngine {
  private live = new Map<string, Live>();
  // wave3-B4: each running attempt's open permission requests and when they expire (epoch ms); the ledger keeps expiresAt too
  private approvalClocks = new Map<string, Map<string, { expiresAt: number; settling?: boolean; timer?: NodeJS.Timeout }>>();
  private requestedExpansions = new Set<string>(); // wave3-B2: expansion requests from a tool, still in the policy
  constructor(private d: EngineDeps) {}

  // ───────── state helpers ─────────
  private envTo(env: EnvironmentRecord, to: EnvironmentState, note?: string) {
    assertEnv(env.state, to);
    this.d.store.mutate(() => { env.history.push({ at: nowIso(), from: env.state, to, note }); env.state = to; });
  }
  wpTo(planId: string, wpId: string, to: WorkPackageState, note?: string) {
    const s = this.d.store.state;
    const cur = s.packageStates[packageKey(planId, wpId)]?.state ?? "Planned";
    if (!wpTransitionAllowed(cur, to)) throw new TransitionError(`illegal work package transition ${cur} → ${to}`);
    this.d.store.mutate((st) => {
      const ps = st.packageStates[packageKey(planId, wpId)] ?? (st.packageStates[packageKey(planId, wpId)] = { state: "Planned", planId, history: [] });
      ps.state = to; ps.planId = planId; ps.history.push({ at: nowIso(), to, note });
    });
  }
  private wpForce(planId: string, wpId: string, to: WorkPackageState, note?: string) { try { this.wpTo(planId, wpId, to, note); } catch { /* best effort for exception paths */ } }
  private exTo(ex: ExecutionAttempt, state: ExecutionAttempt["state"], patch: Partial<ExecutionAttempt> = {}) { this.d.store.mutate(() => { Object.assign(ex, patch, { state }); if (EXEC_TERMINAL.includes(state)) ex.endedAt = nowIso(); }); }
  private emit(type: string, ex: ExecutionAttempt, payload: unknown = {}, extra: { environmentId?: string; artifactRefs?: string[]; actor?: any } = {}) {
    return this.d.ledger.emitEvent({ eventType: type, initiativeId: ex.initiativeId, workPackageId: ex.workPackageId, executionId: ex.executionId, environmentId: extra.environmentId ?? ex.environmentId, runnerId: this.d.store.state.environments[ex.environmentId ?? ""]?.compiled?.physicalPlan?.runnerId ?? this.d.localRunnerId(), causationId: undefined, artifactRefs: extra.artifactRefs, actor: extra.actor, payload });
  }

  readiness(planId: string) {
    const plan = this.d.store.state.plans[planId];
    if (!plan) throw new Error("unknown plan");
    const states = Object.fromEntries(plan.packages.map((p) => [p.metadata.id, this.d.store.state.packageStates[packageKey(planId, p.metadata.id)]?.state ?? "Planned"]));
    return evaluateReadiness(plan, states);
  }

  // ───────── dispatch ─────────
  async dispatch(planId: string, wpId: string, opts: { harness?: HarnessId; checkpointId?: string; approvals?: string[]; network?: string; runnerId?: string; force?: boolean;
    /** model tier for this attempt; defaults to the package's complexity. Set by the engine when it retries one tier up. */
    tier?: ComplexityLevel; escalated?: boolean;
    /** a task-brief revision chosen for this dispatch (a named variant, resolved by the caller); the active one otherwise */
    brief?: { revision: number; variant?: string } } = {}): Promise<ExecutionAttempt> {
    const plan = this.d.store.state.plans[planId];
    if (!plan) throw new Error(`unknown plan ${planId}`);
    const wp = plan.packages.find((p) => p.metadata.id === wpId);
    if (!wp) throw new Error(`unknown work package ${wpId}`);
    if (plan.approvedDigest && approvedPlanDigest(plan) !== plan.approvedDigest) throw new Error("approved plan content changed");
    if (this.d.hosted && (!plan.executionTarget || plan.executionTarget.runtime !== "docker" ||
      !this.d.runnerInventory().some(r => r.runnerId === plan.executionTarget!.runnerId && r.jobTransport === "pull-v1" &&
        r.runtimes.includes("docker") && r.status === "ready" && !r.executionUnavailable))) {
      throw new Error("Hosted execution requires an approved online Docker worker.");
    }
    if (plan.executionTarget) {
      if (opts.runnerId && opts.runnerId !== plan.executionTarget.runnerId) throw new Error("Dispatch runner differs from approved target");
      opts = { ...opts, runnerId: plan.executionTarget.runnerId };
    }
    const r = this.readiness(planId).find((x) => x.packageId === wpId)!;
    if (!plan.approved || r.blockedBy.length || !r.ready && !opts.force) throw new Error(`work package not dispatchable: ${r.reasons.join("; ")}`);
    for (const source of wp.spec.repositories) {
      if (this.d.store.state.repositories[source.id]?.readOnly && wp.spec.output !== "report") throw new Error("repository policy requires report-only execution");
    }
    const prior = Object.values(this.d.store.state.executions).filter((e) => e.workPackageId === wpId && e.planId === planId);
    if (prior.some((e) => !EXEC_TERMINAL.includes(e.state))) throw new Error(`an attempt for ${wpId} is already active`);
    const attempt = prior.length + 1;
    if (attempt > wp.spec.execution.maxAttempts && !opts.force) throw new Error(`maxAttempts (${wp.spec.execution.maxAttempts}) exhausted`);
    const idem = `${planId}:${wpId}:attempt-${attempt}`;
    const harness = opts.harness ?? wp.spec.execution.preferredHarness;
    if (!this.d.harnesses[harness]) throw new Error("unknown harness");
    // wave2-B2: a plan made with an execution profile runs on that profile's harness; another agent needs a new plan
    if (plan.executionProfile && harness !== plan.executionProfile.harness) {
      throw new Error(`This plan runs on execution profile ${plan.executionProfile.name} (${plan.executionProfile.harness}). Make a new plan to use another agent.`);
    }
    const cur = this.d.store.state.packageStates[packageKey(planId, wpId)]?.state ?? "Planned";
    if (cur !== "Planned" && !wpTransitionAllowed(cur, "Provisioning")) throw new Error(`cannot dispatch from ${cur}`);
    const executionId = this.d.store.state.idempotency[idem] ?? newId("EXEC");
    const ex: ExecutionAttempt = { executionId, attempt, workPackageId: wpId, planId, initiativeId: plan.initiativeId, harness, state: "Requested", idempotencyKey: idem, startedAt: nowIso(), steering: [], checkpointRef: opts.checkpointId, queuedSteering: prior.at(-1)?.queuedSteering?.slice(),
      dispatchOptions: { runnerId: opts.runnerId, approvals: opts.approvals, network: opts.network, ...(opts.tier && { tier: opts.tier }),
        ...(opts.brief && { briefRevision: opts.brief.revision, ...(opts.brief.variant && { briefVariant: opts.brief.variant }) }) } };
    // wave2-A: even attempts that stop before placement have an empty manifest.
    ex.tools = { manifestDigest: compileToolManifest(plan, wpId, executionId, null, null).digest, attached: [], invocations: [] };
    if (opts.tier && !isComplexity(opts.tier)) throw new Error(`unknown model tier ${opts.tier}`);
    this.d.admitExecution?.(ex.initiativeId);
    this.d.store.mutate((s) => { s.idempotency[idem] = executionId; s.executions[executionId] = ex; });
    if (cur === "Planned") this.wpTo(planId, wpId, "Ready", "dependencies satisfied");
    this.wpTo(planId, wpId, "Provisioning", `attempt ${attempt} (${harness})`);
    this.live.set(executionId, { harness: this.d.harnesses[harness], timers: [] });
    void this.runAttempt(ex, wp, plan, opts).catch((e) => this.fail(ex, plan, `${e?.message ?? e}`));
    return ex;
  }

  private async fail(ex: ExecutionAttempt, plan: ExecutionPlan, error: string, wpState: WorkPackageState = "Failed") {
    if (ex.state === "Interrupted") return;
    const live = this.live.get(ex.executionId);
    const env = ex.environmentId ? this.d.store.state.environments[ex.environmentId] : undefined;
    // wave2-A: an unmet required binding is a pre-turn blocker.
    if (error.startsWith("skill binding blocked: ") || error.startsWith("Studio tool preflight failed")) {
      this.d.store.mutate(() => { ex.blocked = { reasons: [error] }; });
      wpState = "Blocked";
    }
    if (live?.cancelled) wpState = "Cancelled";
    if (env && !["Released", "Failed", "Releasing", "Blocked"].includes(env.state)) { try { this.envTo(env, "Failed", error); } catch { /* */ } }
    await this.closeTools(live); // wave3-A
    if (env?.state === "Failed") { this.envTo(env, "Releasing"); if (live?.runtime) await live.runtimeAdapter?.release(live.runtime).catch(() => undefined); this.envTo(env, "Released"); this.emit("environment.released", ex); }
    if (live?.lease) this.d.leases.release(live.lease.leaseId);
    live?.timers.forEach(clearTimeout);
    this.stopApprovalClocks(ex.executionId); // review fix: also when the attempt fails
    if (!EXEC_TERMINAL.includes(ex.state)) this.exTo(ex, live?.cancelled ? "Cancelled" : "Failed", { error });
    this.wpForce(plan.id, ex.workPackageId, wpState, error);
    this.emit("agent.execution.completed", ex, { outcome: "failed", error });
    this.live.delete(ex.executionId);
  }

  private async executionSource(wp: WorkPackage, plan: ExecutionPlan, checkpointId?: string) {
    const s = this.d.store.state;
    const target = wp.spec.repositories[0];
    const original = target.snapshotId ? s.snapshots[target.snapshotId] : Object.values(s.snapshots).find(x => x.repositoryId === target.id && x.commitSha === target.baseline);
    if (!original || original.repositoryId !== target.id || original.commitSha !== target.baseline) throw new Error("baseline snapshot not found");
    const checkpoint = checkpointId ? s.checkpoints[checkpointId] : undefined;
    const origin = checkpoint && s.executions[checkpoint.executionId];
    if (checkpointId && (!origin || origin.planId !== plan.id || origin.workPackageId !== wp.metadata.id)) {
      throw new Error("checkpoint belongs to a different plan or package");
    }
    let snapshot: RepositorySnapshot = original;
    const dependencyInputs: NonNullable<ExecutionAttempt["dependencyInputs"]> = [];
    const accepted = Object.values(s.deliveries).flatMap(delivery => {
      const batch = s.batches[delivery.batchId ?? ""];
      if (delivery.outcome !== "created" || batch?.initiativeId !== plan.initiativeId || batch.state !== "published") return [];
      if (batch.acceptedHead && batch.candidatePath) return [batch];
      const execution = s.executions[s.changeSets[batch.changeSetIds[0]]?.executionId];
      const repositoryId = s.plans[execution?.planId]?.packages.find(w => w.metadata.id === execution.workPackageId)?.spec.repositories[0].id;
      const acceptedHead = delivery.ref?.split("@")[1];
      return repositoryId && acceptedHead ? [{ ...batch, repositoryId, acceptedHead, candidatePath: s.repositories[repositoryId].path }] : [];
    });
    const requestedBase = checkpoint?.sourceBaseline;
    if (requestedBase && requestedBase !== original.commitSha && !origin?.workspaceMembers) {
      const batch = accepted.find(b => b.repositoryId === target.id && b.acceptedHead === requestedBase);
      if (!batch) throw new Error("checkpoint source is no longer available");
      snapshot = { ...original, commitSha: batch.acceptedHead!, sourcePath: batch.candidatePath };
    }
    if (origin?.dependencyInputs) return { snapshot, dependencyInputs: origin.dependencyInputs, checkpoint, members: origin.workspaceMembers?.map(m => ({ ...m, sourcePath: this.sourceFor(m.repositoryId, m.commit) })) };
    const mounts = new Map<string, { commit: string; sourcePath: string }>();
    for (const edge of wp.spec.dependencies) {
      if (isContractGate(edge)) {
        for (const contract of requiredContracts(plan, edge)) {
          const approval = plan.contractApprovals?.[contract];
          if (!approval) throw new Error(`contract approval required: ${contract}`);
          dependencyInputs.push({ package: edge.package, condition: edge.condition, contract, digest: approval.digest, evidenceRef: approval.artifactRef });
        }
        continue;
      }
      const predecessor = plan.packages.find(w => w.metadata.id === edge.package);
      const results = Object.values(s.executions).filter(e => e.planId === plan.id && e.workPackageId === edge.package && e.state === "Succeeded" && e.evidenceRef);
      const integrated = edge.condition === "integrated" || edge.condition === "delivered";
      const batch = integrated && accepted.filter(b => b.changeSetIds.some(id => results.some(e => e.changeSetId === id))).at(-1);
      const execution = (batch ? results.find(e => batch.changeSetIds.includes(e.changeSetId!)) : results.at(-1));
      if (!execution || integrated && !batch && !execution.reportRef) throw new Error(`accepted dependency missing: ${edge.package}`);
      const commit = batch ? batch.acceptedHead : s.changeSets[execution.changeSetId ?? ""]?.commit ?? execution.sourceBaseline;
      const verifierEvidence = edge.kind === "artifact" && execution.evidenceRef
        ? this.d.artifacts.getJson<ExecutionEvidence>(execution.evidenceRef)?.workflowEvidence?.uri : undefined;
      const otherRepository = predecessor && predecessor.spec.repositories[0].id !== target.id ? s.repositories[predecessor.spec.repositories[0].id] : undefined;
      const upstreamRepository = predecessor?.spec.repositories[0].id;
      if (batch && batch.acceptedHead && batch.candidatePath && upstreamRepository && !wp.spec.repositories.some(r => r.id === upstreamRepository)) {
        mounts.set(upstreamRepository, { commit: batch.acceptedHead, sourcePath: batch.candidatePath }); // its integrated code is mounted read-only
      }
      const published = batch ? Object.values(s.deliveries).find(d => d.batchId === batch.id && d.outcome === "created")?.package : undefined;
      dependencyInputs.push({ package: edge.package, condition: edge.condition, commit, evidenceRef: execution.reportRef ?? verifierEvidence ?? execution.evidenceRef,
        ...otherRepository && { upstream: { repository: otherRepository.name, title: predecessor!.spec.title, changedFiles: (s.changeSets[execution.changeSetId ?? ""]?.changedFiles ?? []).slice(0, 40),
          ...(published?.state === "published" && { package: { name: published.name, version: published.version, registry: published.registry } }) } } });
      if (batch && predecessor?.spec.repositories[0].id === target.id && batch.acceptedHead !== snapshot.commitSha) {
        const containsPrior = await git(batch.candidatePath!, "merge-base", "--is-ancestor", snapshot.commitSha, batch.acceptedHead!);
        if (containsPrior.code === 0) {
          snapshot = { ...original, commitSha: batch.acceptedHead!, sourcePath: batch.candidatePath };
        } else {
          const containsDependency = await git(snapshot.sourcePath ?? s.repositories[target.id].path, "merge-base", "--is-ancestor", batch.acceptedHead!, snapshot.commitSha);
          if (containsDependency.code !== 0) throw new Error("dependency commits diverge from the approved baseline");
        }
      }
    }
    return { snapshot, dependencyInputs, checkpoint, members: this.sharedMembers(wp, plan, snapshot, mounts) };
  }

  /** A shared-workspace change is delivered per repository: one change set (and commit) for each repository that changed. */
  private async recordMemberChanges(ex: ExecutionAttempt, wp: WorkPackage, ws: { workspaceId: string; path: string }, commit: string, members: CompositeMember[], parent: string) {
    const root = join(this.d.workspaces.root, `${ws.workspaceId}.members`);
    const parts = await splitComposite(ws.path, commit, members, root, `${wp.metadata.id}: ${wp.spec.title}\n\nExecution: ${ex.executionId}`);
    for (const part of parts) {
      const diff = await git(part.path, "diff", "--binary", part.member.commit, part.commit);
      if (diff.code) throw new Error(diff.stderr);
      const ref = this.d.artifacts.put(diff.stdout, "text/x-diff");
      const change: ChangeSet = { id: newId("CS"), executionId: ex.executionId, workPackageId: wp.metadata.id, baseline: part.member.commit, commit: part.commit,
        changedFiles: part.files, diffRef: ref.uri, createdAt: nowIso(), repositoryId: part.member.repositoryId, derivedFrom: parent, memberDir: part.member.dir };
      this.d.store.mutate(st => { st.changeSets[change.id] = change; });
    }
  }

  /** A git checkout that holds `commit` of a repository, for laying out a shared workspace. */
  private sourceFor(repositoryId: string, commit: string) {
    const s = this.d.store.state;
    const snap = Object.values(s.snapshots).find(x => x.repositoryId === repositoryId && x.commitSha === commit && x.sourcePath);
    if (snap?.sourcePath) return snap.sourcePath;
    // mounted upstream code is an integrated commit: delivered as a patch or pull request, it exists only in the integration candidate
    const batch = Object.values(s.batches).find(b => (b.repositoryId === repositoryId || b.destinationRepositoryId === repositoryId) &&
      (b.acceptedHead === commit || b.validatedHead === commit) && b.candidatePath && existsSync(b.candidatePath));
    return batch?.candidatePath ?? s.repositories[repositoryId].path;
  }

  /**
   * The repositories laid out side by side when a step changes several repositories, or needs another repository's
   * integrated code (a dependency in a different repository). Undefined for the ordinary one-repository step.
   */
  private sharedMembers(wp: WorkPackage, plan: ExecutionPlan, primary: RepositorySnapshot, mounts: Map<string, { commit: string; sourcePath: string }>): CompositeMember[] | undefined {
    // Comparison workflows (migration, conversion, performance) can run inside the repository's directory. Other kinds of
    // workflow-specific checks (previews, audits, service checks) name files and run commands from the repository root and
    // keep working one repository at a time.
    const specialised = !movableChecks(wp.spec.checks);
    if (wp.spec.repositories.length === 1 && (!mounts.size || specialised)) return undefined;
    if (specialised) throw new Error("a step that changes several repositories together cannot use workflow-specific checks; split it into one step per repository");
    const s = this.d.store.state;
    const task = s.initiatives[plan.initiativeId];
    const dirs = repositoryDirectories((task?.repositoryIds ?? wp.spec.repositories.map(r => r.id)).map(id => ({ id, name: s.repositories[id]?.name ?? id })));
    const dirOf = (id: string) => dirs[id] ?? s.repositories[id].name;
    const members: CompositeMember[] = wp.spec.repositories.map((source, index) => {
      const repo = s.repositories[source.id];
      const snap = index === 0 ? primary : (source.snapshotId ? s.snapshots[source.snapshotId] : Object.values(s.snapshots).find(x => x.repositoryId === source.id && x.commitSha === source.baseline));
      if (!snap || snap.repositoryId !== source.id || snap.commitSha !== source.baseline && index > 0) throw new Error(`baseline snapshot not found for ${repo?.name ?? source.id}`);
      return { repositoryId: source.id, name: repo.name, dir: dirOf(source.id), access: "write" as const, commit: snap.commitSha, sourcePath: snap.sourcePath ?? repo.path };
    });
    for (const [repositoryId, mount] of mounts) {
      members.push({ repositoryId, name: s.repositories[repositoryId].name, dir: dirOf(repositoryId), access: "read", commit: mount.commit, sourcePath: mount.sourcePath });
    }
    return members;
  }

  private envRequestFor(wp: WorkPackage, harness: HarnessId, opts: { approvals?: string[]; network?: string; runnerId?: string }, commit: string): EnvironmentRequest {
    const repoId = wp.spec.repositories[0].id;
    const selected = this.d.runnerInventory().find(r => r.runnerId === (opts.runnerId ?? this.d.localRunnerId()));
    return {
      platform: opts.runnerId || harness === "fixture" ? selected?.platform : undefined,
      runnerId: opts.runnerId,
      preferRuntime: harness === "fixture" ? "native" : opts.runnerId ? selected?.runtimes[0] : undefined,
      repositoryId: repoId, commit, workPackage: wp, harness,
      approvals: opts.approvals, network: opts.network ?? wp.spec.execution.network, requireLive: true,
    };
  }

  /**
   * The model tier this attempt runs on, resolved for its harness (packages/planning-engine/model-tiers.ts `resolveTierAt`):
   * what the package pins, else the defaults of the runner and environment it landed on, else the tier table in Settings.
   * Returns a copy of the package with `execution.model` / `effort` filled in, which is what the adapter reads; the approved
   * plan is not touched. It runs once before placement (so a blocked attempt still records its tier) and again once the
   * runner is known.
   */
  private withModelTier(ex: ExecutionAttempt, wp: WorkPackage, opts: { tier?: ComplexityLevel; escalated?: boolean }, pinned: { model?: string; effort?: string },
    placement?: { runnerId: string; environmentId?: string }): WorkPackage {
    const tier = opts.tier ?? wp.spec.complexity?.level ?? "medium";
    const settings = this.d.store.state.settings ?? {};
    const environment = placement?.environmentId ? settings.environments?.[placement.environmentId] : undefined;
    // wave1-B: the task's scoped table stands in for the Settings table (it already includes it); runner and environment defaults
    // still win, unless a policy locks the model tiers, in which case nothing narrower may change them
    const scoped = this.d.scopedTiers?.(ex.initiativeId);
    const layers: TierLayer[] = placement && !scoped?.locked ? [{ source: "runner", id: placement.runnerId, table: settings.runnerModelTiers?.[placement.runnerId] },
      ...(environment ? [{ source: "environment" as const, id: environment.id, table: environment.modelTiers }] : [])] : [];
    // wave2-B2: the plan's execution profile names a tier table over the scoped one, unless a policy locks the tiers
    const profile = this.d.store.state.plans[ex.planId]?.executionProfile;
    const profileTiers = scoped?.locked ? undefined : profile?.modelTiers;
    const choice = resolveTierAt(withProfileTiers(scoped?.table ?? settings.modelTiers, profileTiers), layers, ex.harness, tier, pinned);
    const from = choice.source !== "table" ? undefined : profileTiers?.[ex.harness]?.[tier] ? { source: "profile" as const, id: profile!.id } // wave2-B2
      : scoped?.sourceOf(ex.harness, tier); // wave1-B
    this.d.store.mutate(() => { ex.modelTier = { tier, ...(choice.model && { model: choice.model }), ...(choice.effort && { effort: choice.effort }),
      ...(opts.escalated && { escalated: true }), ...(choice.ignored && { ignored: choice.ignored }), source: from?.source ?? choice.source,
      ...((from?.id ?? choice.sourceId) && { sourceId: from?.id ?? choice.sourceId }) }; });
    const copy = structuredClone(wp);
    delete copy.spec.execution.model; delete copy.spec.execution.effort;
    if (choice.model) copy.spec.execution.model = choice.model;
    if (choice.effort) copy.spec.execution.effort = choice.effort;
    return copy;
  }

  private async runAttempt(ex: ExecutionAttempt, wp: WorkPackage, plan: ExecutionPlan, opts: { harness?: HarnessId; checkpointId?: string; approvals?: string[]; network?: string; runnerId?: string; tier?: ComplexityLevel; escalated?: boolean }) {
    const live = this.live.get(ex.executionId)!;
    const s = this.d.store.state;
    let repo = s.repositories[wp.spec.repositories[0].id];
    for (const entry of wp.spec.skillLock ?? []) {
      // wave1-B3: bundleDigest and bindingPolicy sit outside the skill digest (the approved plan digest covers them)
      if (!lockDigestHolds(entry)) throw new Error(`approved skill digest mismatch: ${entry.id}`);
    }
    // wave1-B3: resolve bundled skills against the harness and integration before anything is provisioned
    // The executing runner can provide a different integration or binary version.
    const discovered = hasBundledSkills(wp) && !this.d.hosted ? await live.harness.discover() : undefined; // wave2-B4: its version gates skill discovery
    let skills = hasBundledSkills(wp)
      ? SkillAttempt.for(wp, ex.harness, integrationFor(ex.harness, discovered?.integration.active), this.d.artifacts) : undefined;
    if (skills) skills.harnessVersion = discovered?.version; // wave2-B4
    // wave2-A: fail impossible locks before provisioning. A different protocol or worker version
    // can still supply a binding for this harness, so resolve those after negotiation.
    if (skills) {
      skills.resolve();
      const impossible = skills.evidence().filter(e => e.resolution.route === "blocked" &&
        !e.resolution.candidates.some(c => c.binding.harness === ex.harness && c.binding.kind !== "task-brief"));
      if (impossible.length && this.skillsBlocked(ex, plan, skills, impossible.map(e => e.resolution.blockedReason!))) return;
    }
    const pinned = { model: wp.spec.execution.model, effort: wp.spec.execution.effort };
    wp = this.withModelTier(ex, wp, opts, pinned);
    // wave2-B2: a revoked or missing model connection stops the attempt here, before anything is provisioned
    const route = plan.executionProfile && this.d.modelRoute?.check(plan.executionProfile);
    if (route && route.blocked) {
      this.exTo(ex, "Failed", { error: `model connection blocked: ${route.blocked}`, blocked: { reasons: [route.blocked] } });
      this.wpForce(plan.id, wp.metadata.id, "Blocked", route.blocked);
      this.emit("agent.execution.completed", ex, { outcome: "blocked", reasons: [route.blocked] });
      this.live.delete(ex.executionId);
      return;
    }
    let { snapshot, dependencyInputs, checkpoint, members } = await this.executionSource(wp, plan, opts.checkpointId);
    // several repositories, or upstream code to build against: one shared workspace, treated as a single tree from here on
    const sharedMembers = members;
    if (sharedMembers) {
      const built = await buildComposite(join(dirname(this.d.workspaces.root), "composites", ex.executionId), sharedMembers);
      const shared: Repository = { id: `SHARED-${ex.executionId}`, name: `${wp.metadata.id} workspace`, path: built.path, kind: "git", registeredAt: nowIso(), internal: true };
      snapshot = { ...snapshot, id: `SNAP-${ex.executionId}`, repositoryId: shared.id, commitSha: built.commit, treeDigest: built.commit, includesUncommitted: false,
        sourcePath: built.path, profile: undefined, branch: undefined };
      this.d.store.mutate(st => { st.repositories[shared.id] = shared; });
      repo = shared;
      wp = inSharedWorkspace(wp, { repositoryId: shared.id, commit: built.commit, snapshotId: snapshot.id }, sharedMembers);
    }
    this.d.store.mutate(() => {
      ex.sourceBaseline = snapshot.commitSha; ex.dependencyInputs = dependencyInputs;
      if (sharedMembers) ex.workspaceMembers = sharedMembers.map(({ sourcePath: _source, ...member }) => member);
    });

    // 1 ── compile environment
    this.exTo(ex, "Provisioning");
    const environmentId = newId("ENV");
    const env: EnvironmentRecord = { environmentId, revision: 1, state: "Requested", workPackageId: wp.metadata.id, executionId: ex.executionId, compiled: null as any, readiness: [], history: [{ at: nowIso(), from: null, to: "Requested" }], revisions: [] };
    this.d.store.mutate((st) => { st.environments[environmentId] = env; ex.environmentId = environmentId; });
    this.envTo(env, "Resolving");
    const profile: RepositoryProfile | undefined = (sharedMembers || snapshot.commitSha !== wp.spec.repositories[0].baseline) && snapshot.sourcePath
      ? await scanRepository(repo.id, snapshot.sourcePath)
      : snapshot.profile ?? s.profiles[repo.id];
    live.envRequest = { ...this.envRequestFor(wp, ex.harness, opts, snapshot.commitSha), ...(plan.executionTarget && { platform: plan.executionTarget.platform, requiredRuntime: plan.executionTarget.runtime }), environmentId, profile };
    if (ex.harness === "fixture" && !opts.network && !wp.spec.execution.network) live.envRequest.network = "approved-registry";
    if (route && route.hosts) live.envRequest.modelHosts = route.hosts; // wave2-B2: Docker egress follows the bound connection
    // model-broker: when every integration this harness can launch takes a provider base URL (and the profile names none that
    // cannot), Studio's model proxy signs the run's requests with the connection's key on a local Docker runner
    const brokerable = MODEL_BROKER_INTEGRATIONS[ex.harness];
    const namedIntegration = plan.executionProfile?.integration;
    if (route && route.hosts && plan.executionProfile?.connectionId && brokerable && this.d.modelRoute?.broker &&
        (!namedIntegration || namedIntegration === "auto" || brokerable.includes(namedIntegration))) {
      live.envRequest.modelBroker = { connectionId: plan.executionProfile.connectionId,
        runnerIds: this.d.runnerInventory().map(r => r.runnerId).filter(id => this.d.isLocalRunner(id)) };
    }
    // A non-default network profile is a policy exception. Record who asked for it and where, so it is auditable.
    if (opts.network && opts.network !== this.d.factory.policy.defaultNetwork) {
      this.emit("policy.network.consent", ex, { network: opts.network, defaultNetwork: this.d.factory.policy.defaultNetwork, runnerId: opts.runnerId ?? null });
    }
    let compiled = this.d.factory.compile(live.envRequest);
    if (compiled.status === "blocked" && !opts.runnerId && !live.envRequest.platform && compiled.graph.platform.os === "linux") {
      for (const runner of this.d.runnerInventory().filter(r => this.d.isLocalRunner(r.runnerId))) {
        const localRequest = { ...live.envRequest, platform: runner.platform, preferRuntime: runner.runtimes[0] };
        const localCompiled = this.d.factory.compile(localRequest);
        if (localCompiled.status === "compiled") { live.envRequest = localRequest; compiled = localCompiled; break; }
      }
    }
    this.d.store.mutate(() => { env.compiled = compiled; });
    this.emit("environment.requirements.extracted", ex, { count: compiled.requirements.length, sources: [...new Set(compiled.requirements.map((r) => r.source?.kind))] });
    if (compiled.status === "blocked") {
      this.envTo(env, "Blocked", compiled.blockedReasons.join("; "));
      this.exTo(ex, "Failed", { error: `environment blocked: ${compiled.blockedReasons.join("; ")}`, blocked: { reasons: compiled.blockedReasons, remedy: compiled.remedy } });
      this.wpForce(plan.id, wp.metadata.id, compiled.policy.decisions.some((d) => d.effect === "require-approval" && d.rule !== "inferred.requires-approval") ? "ApprovalRequired" : "Blocked", compiled.blockedReasons.join("; "));
      this.emit("agent.execution.completed", ex, { outcome: "blocked", reasons: compiled.blockedReasons });
      this.live.delete(ex.executionId);
      return;
    }
    this.d.store.mutate(() => { env.revisions.push({ revision: 1, digest: compiled.lock!.environmentDigest, reason: "initial compilation", at: nowIso() }); });
    this.envTo(env, "Compiled", compiled.lock!.environmentDigest);
    this.emit("environment.compiled", ex, { digest: compiled.lock!.environmentDigest, components: compiled.lock!.components.length });
    const pp = compiled.physicalPlan!;
    this.emit("environment.resolved", ex, { runtime: pp.runtime, runner: pp.runnerId, imageKey: pp.imageKey, reuse: pp.reuseStrategy });
    if (this.d.managedPool) {
      const workspace = this.d.workspaceOfTask!(s.initiatives[ex.initiativeId]);
      if (live.cancelled) throw new Error("managed build cancelled");
      live.build = new AbortController();
      const started = Date.now();
      const prepared = await this.d.managedPool.prepare(pp, workspace, live.build.signal);
      if (live.cancelled || !this.d.runnerInventory().some(r => r.runnerId === pp.runnerId && !r.executionUnavailable && r.status === "ready")) {
        throw new Error("managed worker lost while building the environment image");
      }
      const image = prepared.managedImage;
      this.d.store.mutate(() => { Object.assign(pp, prepared); pp.cacheStatus = Date.parse(image.builtAt) < started ? "hit" : "miss"; });
      this.emit(pp.cacheStatus === "hit" ? "environment.image.cache_hit" : "environment.image.built", ex,
        { imageKey: pp.imageKey, managedImage: image, waitMs: Date.now() - started });
    } else if (pp.runtime !== "native") this.emit(pp.cacheStatus === "hit" ? "environment.image.cache_hit" : "environment.image.built", ex, { imageKey: pp.imageKey });
    // executions bound to another runner never run in-process: they go through the remote dispatch adapter. A shared
    // workspace travels like any other: it is one Git tree here, shipped whole (read-only members included), and its
    // result comes back as one patch that is split per repository below, exactly as for a local run.
    const offHost = !this.d.isLocalRunner(pp.runnerId) && (pp.runtime === "native" || pp.runtime === "docker");
    const runtimeAdapter = offHost ? this.d.runtimes.remote : this.d.runtimes[pp.runtime];
    if (!runtimeAdapter) throw new Error(`no runtime adapter for ${pp.runtime}`);
    live.runtimeAdapter = runtimeAdapter;
    const remote = runtimeAdapter instanceof PullRuntimeAdapter ? runtimeAdapter : undefined;
    // where the step landed: its runner, the runtime it reached and the environment that covers them (items 7.4 and 7.7)
    const poolId = this.d.runnerInventory().find(r => r.runnerId === pp.runnerId)?.poolId ?? pp.poolId;
    const landed = remote ? "remote" : pp.runtime;
    const placedIn = environmentFor(Object.values(s.settings?.environments ?? {}), landed, poolId);
    this.d.store.mutate(() => { ex.placement = { runnerId: pp.runnerId, runtime: landed, ...(poolId && { poolId }), ...(placedIn && { environmentId: placedIn.id }) }; });
    wp = this.withModelTier(ex, wp, opts, pinned, ex.placement);
    // 2 ── provision + hydrate
    this.envTo(env, "Provisioning");
    // wave3-A: a legacy worker cannot establish a channel. Block before provisioning.
    const relay = remote ? remote.supportsStudioTools(pp.runnerId) ? "runner" : "upgrade" : landed === "docker" ? "docker" : undefined;
    if (relay === "upgrade" && wp.spec.toolGrants?.some(g => g.required !== false)) {
      const unrelayed = compileToolManifest(plan, wp.metadata.id, ex.executionId, null, landed, relay);
      this.d.store.mutate(() => {
        ex.tools!.manifestDigest = unrelayed.digest;
        ex.blocked = { reasons: [...unrelayed.blockedReasons] };
      });
      await this.fail(ex, plan, unrelayed.blockedReasons.join("; "), "Blocked");
      return;
    }
    const ws = await this.d.workspaces.create(repo, snapshot, ex.executionId, "clone");
    this.d.store.mutate(() => { ex.workspaceId = ws.workspaceId; });
    if (checkpoint?.currentDiff && wp.spec.output !== "report") {
      const r = await this.d.workspaces.applyPatch(ws, checkpoint.currentDiff);
      this.emit("agent.checkpoint.created", ex, { restored: opts.checkpointId, ...r });
      if (!r.ok) throw new Error(`checkpoint restore failed: ${r.detail}`);
    }
    // model-broker: the connection's key goes from the model connection service to the local Docker runtime, nowhere else
    const modelBroker = pp.modelBroker && !offHost && plan.executionProfile ? this.d.modelRoute?.broker?.(plan.executionProfile) : undefined;
    if (pp.modelBroker && !modelBroker) throw new Error("model connection blocked: Studio's model proxy cannot sign requests for this run's connection");
    const runtime = await runtimeAdapter.provision(pp, ws.path, { executionId: ex.executionId, readOnlySource: wp.spec.output === "report", modelAccess: !!pp.modelHosts?.length, ...(modelBroker && { modelBroker }) });
    live.runtime = runtime;
    this.d.store.mutate(() => {
      env.runtimeId = runtime.runtimeId;
      env.runtimeImageId = runtime.imageId;
      env.runtimeServiceImages = runtime.serviceImageIds;
    });
    this.emit("environment.provisioned", ex, { runtimeId: runtime.runtimeId, imageId: runtime.imageId, workspace: ws.workspaceId, strategy: ws.strategy });
    this.envTo(env, "Hydrating");
    // enforce the security boundary BEFORE any repository-controlled code or harness runs (§19)
    const enforcement = await runtimeAdapter.enforce(runtime, { network: compiled.logicalPlan!.security.network, allowPaths: [ws.path], denyPaths: [repo.path], privileged: false, cpu: pp.resources.cpu, memoryGB: pp.resources.memoryGB });
    const enfRef = this.d.artifacts.putJson(enforcement);
    // wave2-A: negotiate against the executing runtime before resolving and staging approved skills.
    // wave1-A: freeze the actual version and rendered context before the worker accepts the job.
    const probes = remote ? await remote.probeIntegrations(runtime, ex.harness) :
      await probeHarnessIntegrations(this.d.harnesses, ex.harness, runtime);
    // wave2-B3: the task's effective harnessIntegrations entry (its scopes over the YAML seed) stands in for the YAML settings,
    // and the attempt records which scope chose it. A choice that cannot resolve fails here, before any model turn.
    const scopedIntegration = this.d.harnessIntegrations?.(ex.initiativeId, ex.harness);
    let settings = scopedIntegration?.settings ?? this.d.factory.registry.get("harness." + ex.harness)?.spec.harnessSettings;
    let setting: ExecutionAttempt["integrationSetting"] = scopedIntegration && { source: scopedIntegration.source, ...(scopedIntegration.sourceId && { sourceId: scopedIntegration.sourceId }) };
    // wave2-B2: the plan's pinned execution profile, when it names an integration, requires it over any scoped choice
    // (it blocks with a reason when the runner lacks it)
    const named = plan.executionProfile?.integration;
    if (named && named !== "auto") {
      const lock = scopedIntegration?.lock, locked = scopedIntegration?.settings;
      const protocolOf = (id: string) => id.endsWith(".acp") ? "acp" : "cli";
      if (lock && locked && locked.integration !== named && !((locked.integration ?? "auto") === "auto" && [protocolOf(named), "auto"].includes(locked.protocol ?? "cli"))) {
        throw new Error(`integration preflight failed for ${ex.harness}: execution profile ${plan.executionProfile!.name} names ${named}, but the ${lock.scope} locks ` +
          `${ex.harness} to ${locked.integration ?? "auto"} over ${locked.protocol ?? "cli"} (${lock.reason})`);
      }
      settings = { protocol: settings?.protocol ?? "cli", integration: named } satisfies HarnessSettings;
      setting = { source: "profile", sourceId: plan.executionProfile!.id };
    }
    if (setting) this.d.store.mutate(() => { ex.integrationSetting = setting; });
    let selected: ReturnType<typeof selectIntegration>;
    try { selected = selectIntegration(ex.harness, settings, probes, ""); }
    catch (error) { throw new Error(`integration preflight failed for ${ex.harness}: ${error instanceof Error ? error.message : String(error)}`); }
    const { integration, available } = selected;
    // an operator's DEVSTUDIO_HARNESS_INTEGRATION override wins over every setting: then no scope or profile chose it
    const overridden = setting && integration.requested !== (settings?.integration ?? "auto");
    this.d.store.mutate(() => { ex.integration = integration; if (overridden) delete ex.integrationSetting; });
    if (!available) throw new Error(`integration preflight failed for ${integration.id}: ${integration.reason}`);
    // model-broker: a brokered runtime reaches the connection's hosts only, so its integration must take the proxy's base URL
    if (runtime.modelBroker && !MODEL_BROKER_INTEGRATIONS[ex.harness]?.includes(integration.id)) {
      throw new Error(`integration preflight failed for ${integration.id}: it cannot be pointed at Studio's model proxy, which signs this run's model requests`);
    }
    // wave2-A: an approved tool requiring an unavailable relay blocks before any model turn.
    const manifest = compileToolManifest(plan, wp.metadata.id, ex.executionId, integration.id, landed, relay);
    this.d.store.mutate(() => { ex.tools!.manifestDigest = manifest.digest; });
    if (manifest.blockedReasons.length) {
      this.d.store.mutate(() => { ex.blocked = { reasons: [...manifest.blockedReasons] }; });
      await this.fail(ex, plan, manifest.blockedReasons.join("; "), "Blocked");
      return;
    }
    // wave3-B2: a required connection-backed tool blocks here too when the project has no active approved connection for it
    const unconnected = connectionBlockers(this.d.store.state, plan, manifest);
    if (unconnected.length) {
      this.d.store.mutate(() => { ex.blocked = { reasons: unconnected }; });
      await this.fail(ex, plan, unconnected.join("; "), "Blocked");
      return;
    }
    if (skills) {
      skills = SkillAttempt.for(wp, ex.harness, integration.id, this.d.artifacts)!;
      skills.harnessVersion = integration.binaryVersion;
      if (this.skillsBlocked(ex, plan, skills, skills.resolve({ runnerId: pp.runnerId, remote: !!remote, runtime: landed }), env)) return;
      const staging = skills.stage(ws.path, pp.runtime);
      await this.d.workspaces.excludeStaged(ws, staging.staged);
      if (staging.staged.length) this.emit("skill.staged", ex, { paths: staging.staged });
      if (this.skillsBlocked(ex, plan, skills, staging.blocked, env)) return;
    }

    const policyRef = compiled.policy.id;
    const compiledContext = compileContext({ wp, plan, profile, layout: sharedMembers?.map(m => ({ dir: m.dir, repository: m.name, access: m.access })), snapshotRef: snapshot.id, commit: snapshot.commitSha, artifacts: this.d.artifacts, policyRef, checkpointRef: opts.checkpointId, dependencyInputs, steering: ex.queuedSteering?.slice() });
    const contextRef = compiledContext.ref;
    // The brief is rendered once, here (docs/prompt-plan.md §3.4). A retry or a resume continues an earlier attempt, so it
    // keeps that attempt's prompt revisions; a fresh dispatch takes the brief variant chosen for it, or the active revisions.
    const continues = checkpoint ? s.executions[checkpoint.executionId] : undefined;
    const chosen = ex.dispatchOptions?.briefRevision;
    const pins = continues?.promptRefs ?? (chosen !== undefined ? [{ id: "dispatch.task-brief", revision: chosen }] : undefined);
    const toolNote = manifest.tools.length
      ? "\n## Studio tools\n" + manifest.tools.map(tool => `- ${tool.id}: ${tool.description}`).join("\n") + "\n" : "";
    const renderedBrief = renderDispatchBrief(compiledContext.bundle, { harness: ex.harness, prompts: this.d.prompts, pins,
      bindings: runtime.bindings, retry: this.retryNote(continues), extraNote: [skills?.note(), toolNote].join("") || undefined });
    const bundle = { ...compiledContext.bundle, renderedBrief };
    // wave2-A: bind the negotiated descriptor to the final rendered context.
    const descriptor = Object.freeze({ ...selected.descriptor, contextDigest: digestOf(bundle) });
    const briefRef = this.d.artifacts.put(renderedBrief.text, "text/markdown").uri;
    this.d.store.mutate(() => { ex.promptRefs = renderedBrief.promptRefs; ex.briefRef = briefRef; });
    const instructionFiles: Record<string, string> = { "TASK.md": renderedBrief.text };
    if (bundle.repositoryKnowledge) {
      const summary = this.d.artifacts.get(bundle.repositoryKnowledge.summaryRef);
      if (!summary) throw new Error("approved repository knowledge summary is unavailable");
      instructionFiles["repository-knowledge.json"] = summary.toString("utf8");
    }
    for (const ref of bundle.dependencyArtifactRefs) {
      const input = this.d.artifacts.get(ref);
      if (!input) throw new Error(`approved dependency artifact is unavailable: ${ref}`);
      instructionFiles[`dependency-${ref.split("/").at(-1)}.json`] = input.toString("utf8");
    }
    await runtimeAdapter.hydrate(runtime, { contextBundle: bundle, instructionFiles });
    this.emit("environment.hydrated", ex, { contextRef, briefRef, promptRefs: renderedBrief.promptRefs, enforcement: enforcement.boundary, unsupported: enforcement.unsupported },
      { artifactRefs: [contextRef, briefRef, enfRef.uri] });

    // 3 ── readiness
    this.envTo(env, "Verifying");
    const harness = live.harness = resolveHarnessAdapter(this.d.harnesses, ex.harness, descriptor.integrationId);
    const credentialSource = this.d.prepareCredential?.(runtime, pp.runnerId, ex.harness, s.initiatives[plan.initiativeId], plan.executionProfile?.connectionId);
    const runnerPreflight = await remote?.preflight(runtime, ex.harness, descriptor, credentialSource);
    const auth = runnerPreflight?.auth ?? harness.authStatus(runtime);
    const readiness = await runReadinessProbes({ graph: compiled.graph, registry: this.d.factory.registry, runtime, originalRepoPath: repo.path, harnessAuthenticated: auth });
    const lease0 = { leaseId: "-", executionId: ex.executionId } as EnvironmentLease;
    const pre = runnerPreflight?.preflight ?? await harness.preflight(lease0, runtime);
    const allChecks = [...readiness, ...pre.checks];
    // wave2-B2: check the connection again just before the first turn, and say whose key signs this run's model requests
    if (plan.executionProfile?.connectionId && this.d.modelRoute) {
      const again = this.d.modelRoute.check(plan.executionProfile);
      if (again.blocked) throw new Error(`model connection blocked: ${again.blocked}`);
      allChecks.push(this.d.modelRoute.preflight(plan.executionProfile, pp.runtime, descriptor.integrationId, !!runtime.modelBroker,
        credentialSource === "connection:" + plan.executionProfile.connectionId));
    }
    const readinessRef = this.d.artifacts.putJson(allChecks);
    this.d.store.mutate(() => { env.readiness = allChecks; });
    const failed = allChecks.filter((c) => !c.ok && c.blocking !== false);
    if (failed.length) throw new Error(`readiness probes failed: ${failed.map((f) => `${f.probe} (${f.detail})`).join("; ")}`);
    this.envTo(env, "Ready");
    this.emit("environment.verified", ex, { probes: allChecks.length, unsupported: allChecks.filter((c) => c.unsupported).length }, { artifactRefs: [readinessRef.uri] });

    // 4 ── lease
    const lease = this.d.leases.acquire({ executionId: ex.executionId, resourceKey: packageKey(plan.id, wp.metadata.id), environmentDigest: compiled.lock!.environmentDigest, environmentRevision: env.revision, runnerId: pp.runnerId, runtimeId: runtime.runtimeId, workspaceId: ws.workspaceId, readinessEvidenceRef: readinessRef.uri, resourceBindings: runtime.bindings,
      credentialBindings: auth.ok && ex.harness !== "fixture" ? [{ name: `${ex.harness}-model-credential`, broker: runtime.modelBroker ? "studio-model-proxy" : "harness-authentication-manager", scope: `execution:${ex.executionId}`, expiresAt: new Date(Date.now() + 3600_000).toISOString(), redacted: true }] : [] });
    live.lease = lease;
    this.d.store.mutate(() => { ex.leaseId = lease.leaseId; });
    this.envTo(env, "Leased");
    this.emit("environment.lease.acquired", ex, { leaseId: lease.leaseId, fencingToken: lease.fencingToken, expiresAt: lease.expiresAt });
    live.timers.push(setInterval(() => { try { this.d.leases.renew(lease.leaseId, ex.executionId); } catch { /* surfaced at write time */ } }, 60_000));

    // 5 ── launch harness
    // wave1-A
    const request: ExecutionRequest = {
      launchDescriptor: descriptor,
      executionId: ex.executionId, initiativeId: plan.initiativeId, workPackageRef: { id: wp.metadata.id, revision: wp.metadata.revision },
      agent: { role: "engineer", harness: ex.harness, skills: (wp.spec.skillLock ?? wp.spec.skills.flatMap(id => {
        const skill = this.d.factory.registry.skill(id);
        return skill ? [{ ...skill, digest: digestOf(skill) }] : [];
      })).map(({ id, version, digest }) => ({ id, version, digest })) },
      source: { repositoryId: repo.id, baselineCommit: snapshot.commitSha, snapshotRef: snapshot.id },
      environment: { logicalPlanRef: compiled.logicalPlan!.metadata.digest, environmentLockRef: compiled.lock!.environmentDigest, physicalPlanRef: pp.id },
      contextBundleRef: contextRef, policyRef, budget: { timeoutMinutes: wp.spec.execution.timeoutMinutes, maxAttempts: wp.spec.execution.maxAttempts }, checkpointRef: opts.checkpointId,
    };
    const launch = remote ? { command: "", args: [], env: {}, cwd: ws.path, keepStdinOpen: runnerPreflight?.interactive,
      remoteHarness: { harness: ex.harness, context: bundle, launchDescriptor: descriptor } } :
      await harness.prepare(bundle, runtime);
    // wave3-A: the private server configuration is local launch state, outside the hydrated context.
    if (manifest.tools.length) {
      const binding: ToolBinding = { manifest, plan, execution: ex, lease, leases: this.d.leases,
        requests: this.toolRequests(ex, ws.path, live), // wave3-B2
        artifacts: this.d.artifacts, knownSecrets: () => launchSecrets(runtime), isActive: () => this.live.get(ex.executionId) === live && !live.cancelled &&
          this.d.store.state.plans[plan.id] === plan && this.d.store.state.executions[ex.executionId] === ex &&
          ["Provisioning", "Running"].includes(ex.state),
        onInvocation: invocation => {
          this.d.store.mutate(() => { ex.tools!.invocations.push(invocation); });
          this.emit("agent.tool.completed", ex, { ...invocation });
        } };
      try {
        const channel = live.toolChannel = await (remote ? remote.openStudioTools(runtime, binding) : openStudioTools(binding, runtime));
        if (!remote) await attachStudioTools(launch, runtime, integration.id, manifest.tools, channel);
      } catch { throw new Error("Studio tool preflight failed to establish the approved catalog"); }
    }
    if (live.cancelled) throw new Error("execution cancelled before launch");
    this.envTo(env, "Running");
    const t0 = Date.now();
    // wave2-A: only the local ACP controller holds the session gate. Keep it out of the serialized job.
    // wave3-A: the pinned bridges expose different command provenance than the fixture.
    const bridgeSkills = skills && (integration.id === "claude.acp" || integration.id === "pi.acp")
      ? new BridgeSkillCommands(skills.evidence(), runtime.runtime === "native" ? realpathSync(ws.path) : runtime.workdir ?? "/workspace",
        id => skills!.stagedSkillIntact(id, ws.path), rows => this.d.store.mutate(() => { ex.skillEvidence = structuredClone(rows); })) : undefined;
    const acpSkills = skills && isAcpIntegration(integration.id)
      ? bridgeSkills ?? skills.acpCommands(ws.path, () => this.d.store.mutate(() => { ex.skillEvidence = skills!.evidence(); })) : undefined;
    // wave2-A: the controller drives Codex RPC, even for runner-hosted sessions.
    const codexSkills = skills && descriptor.integrationId === "codex.app-server" && supportsCodexBindings(descriptor.expectedVersion)
      ? new CodexSkillBindings(skills, ws.path, () => this.d.store.mutate(() => { ex.skillEvidence = skills!.evidence(); })) : undefined;
    const startRequest = { execution: request, context: bundle, launch, runtime, acpSkills, codexSkills, studioMcp: live.toolChannel?.config, studioTools: manifest.tools, studioMcpProbe: live.toolChannel?.probe };
    const session = await harness.start(startRequest, runtimeAdapter);
    live.session = session;
    if (live.toolChannel) this.d.store.mutate(() => {
      ex.tools!.attached.push({ server: "studio", transport: "stdio", probe: live.toolChannel!.probe, ...(relay && relay !== "upgrade" && { relay }) });
    });

    if (bundle.steering?.length) this.d.store.mutate(() => { ex.queuedSteering = ex.queuedSteering?.slice(bundle.steering!.length); });
    this.exTo(ex, "Running", { sessionId: session.sessionId, interactive: session.interactive, pid: session.pid });
    const tierNote = ex.modelTier ? ` · ${ex.modelTier.tier} tier, model ${ex.modelTier.model ?? "default"}${ex.modelTier.effort ? `, effort ${ex.modelTier.effort}` : ""}` : "";
    this.wpTo(plan.id, wp.metadata.id, "Running", `${ex.harness} session ${session.sessionId}${tierNote}`);
    this.emit("agent.execution.started", ex, { harness: ex.harness, integration: descriptor.integrationId, sessionId: session.sessionId, pid: session.pid, attempt: ex.attempt,
      ...(ex.modelTier && { tier: ex.modelTier.tier, model: ex.modelTier.model ?? null, effort: ex.modelTier.effort ?? null, escalated: !!ex.modelTier.escalated,
        ...(ex.modelTier.ignored && { tierIgnored: ex.modelTier.ignored }), ...(ex.modelTier.source && { tierSource: ex.modelTier.source }),
        ...(ex.modelTier.sourceId && { tierSourceId: ex.modelTier.sourceId }) }) }, { actor: { type: "agent", identity: ex.executionId, harness: ex.harness } });
    const agentTimer = setTimeout(() => {
      this.emit("agent.execution.interrupted", ex, { reason: "timeout budget exceeded" });
      live.cancelled = true;
      void this.closeTools(live); // wave3-A
      void harness.cancel(session);
    }, wp.spec.execution.timeoutMinutes * 60_000);
    live.timers.push(agentTimer);
    if (remote && wp.spec.output !== "report") {
      let saving = false;
      const timer = setInterval(async () => {
        if (saving || ex.state !== "Running") return;
        saving = true;
        try { await this.checkpointRemote(ex.executionId); }
        catch { /* Keep the last complete checkpoint if a transfer is interrupted. */ }
        finally { saving = false; }
      }, 60_000);
      live.timers.push(timer);
    }
    const attemptEnds = Date.now() + wp.spec.execution.timeoutMinutes * 60_000; // wave3-B4: no approval outlives the attempt's limit

    // wave1-A: the ACP adapter normalizes cumulative cost and per-session context occupancy.
    let acpUsage: ExecutionEvidence["acpUsage"];
    let lastError: string | undefined; let exitText = "";
    const skillObserver = skills?.observer([ws.path, "/workspace"]); // wave1-B3
    for await (const e of harness.events(session)) {
      if (ex.state === "Interrupted") return;
      skillObserver?.see(e); // wave1-B3
      const actor = { type: "agent" as const, identity: ex.executionId, harness: ex.harness };
      // wave1-A: ACP metadata belongs to this session and carries child attribution through the ledger.
      const data = e.data as { sessionId?: string; availableCommands?: NonNullable<ExecutionAttempt["availableCommands"]>[string];
        acpUsage?: ExecutionEvidence["acpUsage"]; agentInfo?: NonNullable<ExecutionAttempt["integration"]>["agentInfo"]; protocolVersion?: number } | undefined;
      // wave2-A: retain session metadata and command inventory for every ACP integration.
      if (isAcpIntegration(descriptor.integrationId)) {
        if (data?.acpUsage && (e.type === "completed" || e.type === "error")) acpUsage = data.acpUsage;
        if (e.type === "session.started") this.d.store.mutate(() => {
          Object.assign(integration, { protocolVersion: data?.protocolVersion, agentInfo: data?.agentInfo });
        });
        if (data?.sessionId && data.availableCommands) {
          const { sessionId, availableCommands } = data;
          this.d.store.mutate(() => { ex.availableCommands = { ...ex.availableCommands, [sessionId]: availableCommands }; });
        }
      }
      const metadata = { ...(isAcpIntegration(descriptor.integrationId) || e.type === "session.started" ? { data: e.data } : {}),
        ...(e.child && { child: e.child }) }; // wave3-B4: a harness's own subagent, grouped under this attempt in Run and Review
      if (e.type === "tool.started") this.emit("agent.tool.started", ex, { tool: e.tool, text: e.text, ...metadata }, { actor });
      else if (e.type === "tool.completed") this.emit("agent.tool.completed", ex, { tool: e.tool, text: e.text, ...metadata }, { actor });
      else if (e.type === "approval.requested") this.emit("agent.approval.requested", ex, e, { actor });
      else if (e.type === "interaction.requested") {
        const request = e.data as AgentInteraction;
        // wave3-B4: an approval gets its expiry when Studio records it
        const recorded = request.kind === "approval" ? this.startApprovalClock(ex, live, request, attemptEnds) : request;
        this.emit(request.kind === "question" ? "agent.user_input.requested" : "agent.approval.requested", ex, { ...recorded, ...(e.child && { child: e.child }) }, { actor });
      }
      else if (e.type === "interaction.resolved") {
        const id = (e.data as { id?: unknown } | undefined)?.id;
        if (typeof id === "string" && !this.approvalClocks.get(ex.executionId)?.get(id)?.settling) this.stopApprovalClock(ex.executionId, id); // review fix
        this.emit("agent.interaction.resolved", ex, { ...(e.data as object), ...(e.child && { child: e.child }) }, { actor });
      }
      else if (e.type === "environment.expansion.requested") void this.handleAgentExpansion(ex, e, ws.path);
      else if (e.type === "error") { lastError = e.text; this.emit("agent.message", ex, { level: "error", text: e.text, ...metadata }, { actor }); }
      else if (e.type === "completed" && !e.child) exitText = e.text ?? ""; // wave3-B4: a subagent finishing is not the attempt's exit
      else if (e.type !== "raw" || (e.text && e.text.length < 300)) this.emit("agent.message", ex, { level: e.type === "raw" ? "debug" : "info", text: e.text, kind: e.type, ...metadata }, { actor });
    }
    clearTimeout(agentTimer);
    this.stopApprovalClocks(ex.executionId); // wave3-B4
    await this.closeTools(live); // wave3-A
    const status = await harness.inspect(session);
    if (this.live.get(ex.executionId) !== live) return;
    // Only a cancel Studio asked for (a person, or the timeout budget) is a cancellation. A harness that reports its
    // turn cancelled on its own has failed: its changes are verified and the normal retry policy applies.
    if (status.state === "cancelled" && !live.cancelled) {
      lastError = status.detail ?? AGENT_CANCELLED_TURN;
      this.emit("agent.message", ex, { level: "error", text: lastError }, { actor: { type: "agent", identity: ex.executionId, harness: ex.harness } });
    }
    if (live.cancelled) {
      if (remote) await remote.sync(runtime, ws.baseline).catch(() => {});
      await this.checkpointAndRelease(ex, wp, plan, env, ws, live, "cancelled");
      this.exTo(ex, ex.state === "Interrupted" ? "Interrupted" : "Cancelled");
      this.wpForce(plan.id, wp.metadata.id, ex.state === "Interrupted" ? "Interrupted" : "Cancelled", "cancelled by request");
      this.emit("agent.execution.completed", ex, { outcome: ex.state.toLowerCase() });
      this.live.delete(ex.executionId);
      return;
    }

    // 6 ── collect, checkpoint, verify
    this.envTo(env, "Checkpointing");
    this.exTo(ex, "Checkpointing");
    this.d.leases.assertValid(lease.leaseId, lease.fencingToken); // fenced write
    const reportOutput = wp.spec.output === "report" ? status.reportOutput : undefined;
    if (remote) await remote.sync(runtime, ws.baseline, wp.spec.output === "report" && reportOutput === undefined);
    const commitMessage = wp.spec.output === "report" ? undefined : `${wp.metadata.id}: ${wp.spec.title}\n\nExecution: ${ex.executionId}\nHarness: ${ex.harness}`;
    skills?.afterRun(ws.path, skillObserver); // wave1-B3: staged copy intact? load observed?
    const changes = await this.d.workspaces.captureChanges(ws, ws.baseline, commitMessage);
    const checkOutput = credentialGuard(runtime);
    checkOutput(changes.diff);
    const diffRef = this.d.artifacts.put(changes.diff, "text/x-diff");
    const cs: ChangeSet = { id: newId("CS"), executionId: ex.executionId, workPackageId: wp.metadata.id, baseline: ws.baseline, commit: changes.commit, changedFiles: changes.files, diffRef: diffRef.uri, createdAt: nowIso() };
    const ckpt = this.makeCheckpoint(ex, wp, ws.baseline, changes.diff, compiled.lock!.environmentDigest, lastError);
    this.d.store.mutate((st) => {
      if (wp.spec.output !== "report") { st.changeSets[cs.id] = cs; ex.changeSetId = cs.id; }
      st.checkpoints[ckpt.checkpointId] = ckpt;
      ex.checkpointRef = ckpt.checkpointId;
    });
    this.emit("agent.checkpoint.created", ex, { checkpointId: ckpt.checkpointId, changedFiles: changes.files.length }, { artifactRefs: [diffRef.uri] });

    this.exTo(ex, "Verifying");
    this.wpTo(plan.id, wp.metadata.id, "Verifying");
    const scope = validateScope(wp, changes.files);
    if (!scope.passed && changes.files.length) this.emit("change.scope.violation", ex, { violations: scope.checks.filter((c) => !c.passed) });
    if (remote || runtime.runtime === "docker") {
      await runtimeAdapter.release(runtime);
      live.runtime = undefined;
    }
    const verifiedEnvironment = env.compiled;
    const verification: VerifyContext = {
      source: ws.path, baseline: ws.baseline, candidate: changes.commit, artifacts: this.d.artifacts, checkReport: checkOutput,
      run: (commit, command, overlay) => this.d.verifyTree(ws.path, commit, env, command, overlay),
    };
    const acc = await verifyAcceptance(wp, { ...verification, diff: changes.diff, scope, reportOutput });
    if (skills) { skills.verify(acc.result); this.d.store.mutate(() => { ex.skillEvidence = bridgeSkills?.verified(skills.evidence()) ?? skills.evidence(); }); } // wave3-A
    const preview = scope.passed && acc.result.passed && status.state === "completed" && !live.cancelled && wp.spec.checks?.preview
      ? await capturePreview(verification, wp.spec.checks.preview) : undefined;
    const testRef = acc.testRun ? this.d.artifacts.putJson({ command: wp.spec.verifyCommand, commit: changes.commit, ...acc.testRun }) : undefined;
    const version = integration.binaryVersion ?? runnerPreflight?.version;
    const evidence: ExecutionEvidence = {
      executionTarget: { runnerId: pp.runnerId, runtime: pp.runtime, platform: compiled.graph.platform },
      executionId: ex.executionId, sourceBaseline: ws.baseline, resultCommit: changes.commit, workPackageRevision: wp.metadata.revision,
      contextDigest: descriptor.contextDigest, environmentDigest: verifiedEnvironment.lock!.environmentDigest, environmentLockRef: this.d.artifacts.putJson(verifiedEnvironment.lock).uri,
      ...(pp.managedImage && { managedImage: pp.managedImage }),
      imageDigest: env.runtimeImageId, serviceImageDigests: env.runtimeServiceImages, harnessVersion: `${ex.harness}@${version ?? "unknown"}`, modelIdentifier: ex.harness === "fixture" ? "none (conformance fixture)" : undefined,
      policyDecisionRef: compiled.policy.id, readinessEvidenceRef: readinessRef.uri, changedFiles: changes.files,
      testResults: testRef ? [testRef] : [], workflowEvidence: acc.workflowEvidence ?? acc.report, preview,
      buildResults: [], securityResults: [this.d.artifacts.putJson(acc.result.checks.filter((c) => c.name === "no_secrets_added"))],
      scopeValidation: scope, acceptanceValidation: acc.result,
      // wave1-A
      ...(acpUsage && { acpUsage }),
      resourceUsage: { wallSeconds: Math.round((Date.now() - t0) / 1000), cpu: pp.resources.cpu, memoryGB: pp.resources.memoryGB },
      eventLedgerRef: `ledger://${ex.executionId}`,
      brief: { ref: briefRef, promptRefs: renderedBrief.promptRefs, ...(ex.dispatchOptions?.briefVariant && { variant: ex.dispatchOptions.briefVariant }) },
    };
    const evRef = this.d.artifacts.putJson(evidence);
    this.d.store.mutate(() => { ex.evidenceRef = evRef.uri; });
    this.emit("verification.completed", ex, { passed: acc.result.passed, checks: acc.result.checks, exit: exitText }, {
      artifactRefs: [evRef.uri, ...(preview?.artifact ? [preview.artifact.uri] : [])],
      actor: { type: "system", identity: "verification-engine" },
    });

    await this.release(ex, env, live);
    if (live.cancelled) {
      this.exTo(ex, "Cancelled");
      this.wpForce(plan.id, wp.metadata.id, "Cancelled", "cancelled before delivery");
      this.emit("agent.execution.completed", ex, { outcome: "cancelled" });
      this.live.delete(ex.executionId);
      return;
    }
    if (scope.passed && acc.result.passed && status.state === "completed") {
      if (acc.report) {
        const deliveryId = newId("DEL");
        this.d.store.mutate(s => {
          ex.reportRef = acc.report!.uri;
          ex.state = "Succeeded";
          ex.endedAt = nowIso();
          const ps = s.packageStates[packageKey(plan.id, wp.metadata.id)];
          ps.state = "Delivered";
          ps.history.push({ at: nowIso(), to: "Delivered", note: "verified findings report" });
          s.deliveries[deliveryId] = { id: deliveryId, executionId: ex.executionId, strategy: "findings-report", outcome: "created",
            detail: "findings checked against approved source", artifact: acc.report, idempotencyKey: `report:${ex.executionId}`, createdAt: nowIso() };
          refreshInitiativeDelivery(s, plan.id);
        });
        this.emit("delivery.findings.created", ex, { deliveryId }, { artifactRefs: [acc.report.uri, evRef.uri] });
      } else {
        if (sharedMembers && changes.commit) await this.recordMemberChanges(ex, wp, ws, changes.commit, sharedMembers, cs.id);
        this.exTo(ex, "Succeeded");
        this.wpTo(plan.id, wp.metadata.id, "IntegrationQueued", "evidence passed");
      }
      this.emit("agent.execution.completed", ex, { outcome: "succeeded", evidence: evRef.uri });
      this.live.delete(ex.executionId);
      return;
    }
    // 7 ── failure classification + adaptive retry (Pi invoked only for substantive decisions)
    const cls = this.d.supervisor.classifyFailure({ error: lastError, verificationFailed: !acc.result.passed, scopeViolation: !scope.passed && changes.files.length > 0, exitCode: status.state === "completed" ? 0 : 1 });
    // the harness's own reason (a refusal, a self-cancelled turn) belongs on the attempt beside the classification
    const harnessReason = status.state !== "completed" ? (lastError ?? status.detail)?.slice(0, 300) : undefined;
    this.exTo(ex, "Failed", { error: `${cls.kind}: ${cls.rationale}${harnessReason ? ` (${harnessReason})` : ""}` });
    this.emit("agent.execution.completed", ex, { outcome: "failed", classification: cls }, { actor: { type: "agent", identity: "pi-supervisor" } });
    this.live.delete(ex.executionId);
    if (cls.retry && ex.attempt < wp.spec.execution.maxAttempts) {
      // a failed verification first retries once on this harness one tier up; a harness switch needs fresh network consent
      const escalatedBefore = Object.values(this.d.store.state.executions).some(e => e.planId === plan.id && e.workPackageId === wp.metadata.id && e.modelTier?.escalated);
      const next = retryDecision({ harness: ex.harness, switchHarness: cls.switchHarness,
        // wave2-B2: a profile pins the harness, so its retries stay on it
        chain: plan.executionProfile ? [plan.executionProfile.harness] : [wp.spec.execution.preferredHarness, ...wp.spec.execution.fallbackHarnesses],
        verificationFailed: cls.kind === "implementation" && !acc.result.passed, tier: ex.modelTier?.tier ?? wp.spec.complexity?.level ?? "medium", escalatedBefore,
        network: opts.network, defaultNetwork: this.d.factory.policy.defaultNetwork, runnerId: opts.runnerId, approvals: opts.approvals });
      this.wpForce(plan.id, wp.metadata.id, "RepairRequired", `${next.note} from ${ckpt.checkpointId}`);
      await this.dispatch(plan.id, wp.metadata.id, { harness: next.harness, checkpointId: ckpt.checkpointId, approvals: next.approvals, network: next.network, runnerId: next.runnerId,
        tier: next.tier, escalated: next.escalated, force: true });
    } else this.wpForce(plan.id, wp.metadata.id, acc.result.passed ? "Failed" : "RepairRequired", cls.rationale);
  }

  /**
   * wave1-B3: records the attempt's skill evidence and, when a native-required skill has no eligible binding, stops the
   * attempt before launch with the reasons. Returns true when it stopped the attempt.
   */
  private skillsBlocked(ex: ExecutionAttempt, plan: ExecutionPlan, skills: SkillAttempt, reasons: string[], env?: EnvironmentRecord): boolean {
    this.d.store.mutate(() => { ex.skillEvidence = skills.evidence(); });
    this.emit("skill.resolved", ex, { integration: skills.integrationId, skills: ex.skillEvidence!.map(e => ({ skill: e.skillId, route: e.resolution.route,
      binding: e.resolution.binding?.kind ?? null, fallbackReason: e.resolution.fallbackReason ?? null, blockedReason: e.resolution.blockedReason ?? null })) });
    if (!reasons.length) return false;
    const live = this.live.get(ex.executionId);
    if (env && env.state === "Compiled") { this.envTo(env, "Released", "skill binding blocked"); this.emit("environment.released", ex); }
    else if (env && !["Released", "Blocked"].includes(env.state)) {
      this.envTo(env, "Failed", "skill binding blocked"); this.envTo(env, "Releasing");
      if (live?.runtime) void live.runtimeAdapter?.release(live.runtime).catch(() => undefined);
      this.envTo(env, "Released"); this.emit("environment.released", ex);
    }
    live?.timers.forEach(clearTimeout);
    this.exTo(ex, "Failed", { error: `skill binding blocked: ${reasons.join("; ")}`, blocked: { reasons } });
    this.wpForce(plan.id, ex.workPackageId, "Blocked", reasons.join("; "));
    this.emit("agent.execution.completed", ex, { outcome: "blocked", reasons });
    this.live.delete(ex.executionId);
    return true;
  }

  /**
   * The retry note (dispatch.retry-note) for an attempt that continues one which failed on scope or on its acceptance checks:
   * read from what that attempt recorded, its failure classification and its evidence. Undefined for anything else.
   */
  private retryNote(previous?: ExecutionAttempt): RetryNoteInput | undefined {
    if (previous?.state !== "Failed") return undefined;
    const completed = this.d.ledger.query({ executionId: previous.executionId, type: "agent.execution.completed" }).at(-1);
    const classification = (completed?.payload as { classification?: { kind?: string; rationale?: string } } | undefined)?.classification;
    if (classification?.kind !== "scope" && classification?.kind !== "implementation") return undefined;
    const evidence = previous.evidenceRef ? this.d.artifacts.getJson<ExecutionEvidence>(previous.evidenceRef) : null;
    return {
      attempt: previous.attempt, kind: classification.kind, rationale: classification.rationale ?? "",
      outsideScope: evidence?.scopeValidation.checks.filter(c => !c.passed).map(c => `${c.name} (${c.detail})`),
      failedChecks: evidence?.acceptanceValidation.checks.filter(c => !c.passed && c.name !== "no_scope_violations").map(c => `${c.name}: ${c.detail}`.slice(0, 400)),
    };
  }

  private makeCheckpoint(ex: ExecutionAttempt, wp: WorkPackage, baseline: string, diff: string, lockRef: string, err?: string): PortableCheckpoint {
    const files = [...diff.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1]);
    return {
      checkpointId: newId("CKPT"), executionId: ex.executionId, workPackage: wp, sourceBaseline: baseline, currentDiff: diff, environmentLockRef: lockRef,
      completedRequirements: files.map((f) => `modified ${f}`), remainingAcceptance: wp.spec.acceptance, testResults: [], unresolvedErrors: err ? [err] : [],
      decisions: this.d.store.state.plans[ex.planId]?.solutionDesign.decisions ?? [], createdAt: nowIso(),
    };
  }

  private async checkpointAndRelease(ex: ExecutionAttempt, wp: WorkPackage, _plan: ExecutionPlan, env: EnvironmentRecord, ws: { path: string; baseline: string }, live: Live, reason: string) {
    try {
      if (env.state === "Running") this.envTo(env, "Checkpointing", reason);
      const { diff } = await (async () => { const g = await import("../common/fsutil.ts"); await g.git(ws.path, ...STAGE_ALL); return { diff: (await g.git(ws.path, "diff", "--cached", "--binary", ws.baseline, "--", ".", ":(exclude).devstudio",
        ...this.d.workspaces.stagedPaths(ex.workspaceId).map(p => `:(exclude)${p}`) /* wave1-B3: staged skills never enter a checkpoint */)).stdout }; })();
      if (live.runtime) credentialGuard(live.runtime)(diff);
      const ck = this.makeCheckpoint(ex, wp, ws.baseline, diff, env.compiled.lock?.environmentDigest ?? "", reason);
      this.d.store.mutate((s) => { s.checkpoints[ck.checkpointId] = ck; ex.checkpointRef = ck.checkpointId; });
      this.emit("agent.checkpoint.created", ex, { checkpointId: ck.checkpointId, reason });
    } catch { /* checkpoint is best effort on cancellation */ }
    await this.release(ex, env, live);
  }

  // wave3-A: cancellation, failure and normal completion can race. All wait for the same teardown.
  private async closeTools(live?: Live) {
    if (live?.toolChannel) await (live.closingTools ??= live.toolChannel.close());
  }

  private async release(ex: ExecutionAttempt, env: EnvironmentRecord, live: Live) {
    live.timers.forEach(clearTimeout);
    this.stopApprovalClocks(ex.executionId); // review fix
    if (["Running", "Checkpointing", "Failed", "Leased", "Ready"].includes(env.state)) this.envTo(env, "Releasing");
    await this.closeTools(live); // wave3-A
    if (live.runtime) await live.runtimeAdapter?.release(live.runtime).catch(() => undefined);
    if (live.lease) this.d.leases.release(live.lease.leaseId);
    if (env.state === "Releasing") this.envTo(env, "Released");
    this.emit("environment.released", ex, { workspaceRetained: ex.workspaceId });
  }

  // ───────── steering / cancel / resume / expansion ─────────
  // wave1-A: an ACP interruption waits for the open turn before sending the steering prompt.
  async steer(executionId: string, instruction: string, by = "studio-user", interrupt = false, mode?: SteeringMode /* wave2-B3 */) {
    const ex = this.d.store.state.executions[executionId];
    const live = this.live.get(executionId);
    if (!ex || !["Running", "Interrupted", "Failed"].includes(ex.state)) throw new Error("execution does not accept steering in its current state");
    if (typeof instruction !== "string" || !instruction.trim() || instruction.length > 8_000) throw new Error("enter an instruction of 1 to 8000 characters");
    const canSteer = !!live?.session && ex.state === "Running" && (live.session.interactive ?? (!this.d.hosted && (await live.harness.discover()).supports.steer));
    if (canSteer) {
      if (!live.session!.interactive && live.runtimeAdapter instanceof PullRuntimeAdapter) await live.runtimeAdapter.steer(live.runtime!, instruction);
      else await live.harness.steer(live.session!, instruction, interrupt);
    }
    const delivery = canSteer ? "live" : "next-attempt";
    // wave2-B3: the steering choice is recorded on the attempt with who made it (the route passes the chosen mode)
    const chosen: SteeringMode = mode ?? (interrupt ? "interrupt" : canSteer ? "now" : "next-attempt");
    this.d.store.mutate(() => {
      ex.steering.push(instruction);
      if (!canSteer) (ex.queuedSteering ??= []).push(instruction);
      (ex.steeringChoices ??= []).push({ mode: chosen, instruction, by, at: nowIso(), delivery }); // wave2-B3
    });
    this.emit("agent.steering.submitted", ex, { instruction, delivery, mode: chosen }, { actor: { type: "human", identity: by } });
    return { ok: true, delivery, mode: chosen };
  }
  pendingInteractions(executionId: string): AgentInteraction[] {
    const live = this.live.get(executionId);
    const open = live?.session && !live.cancelled ? live.harness.pendingInteractions?.(live.session) ?? [] : [];
    // wave3-B4: the approval card shows when Studio will refuse the request
    const clocks = this.approvalClocks.get(executionId);
    return open.map(i => i.kind === "approval" && clocks?.has(i.id) ? { ...i, expiresAt: new Date(clocks.get(i.id)!.expiresAt).toISOString() } : i);
  }

  async respondToInteraction(executionId: string, requestId: string, response: AgentInteractionResponse, by = "studio-user") {
    const ex = this.d.store.state.executions[executionId];
    const live = this.live.get(executionId);
    // wave3-B4: a late answer is refused with the reason, also after the attempt ended or the controller restarted
    const clock = this.approvalClocks.get(executionId)?.get(requestId);
    if (clock && !clock.settling && Date.now() >= clock.expiresAt) await this.expireApproval(executionId, requestId);
    const expired = this.expiredApproval(executionId, requestId);
    if (expired || clock?.settling) {
      throw new Error(`${APPROVAL_EXPIRED_REASON}: this permission request expired${expired?.expiresAt ? ` at ${expired.expiresAt}` : ""} and was refused`);
    }
    if (ex?.state !== "Running" || !live?.session || live.cancelled || !live.harness.respond) {
      throw new Error("execution has no active interaction");
    }
    await live.harness.respond(live.session, requestId, response);
    this.stopApprovalClock(executionId, requestId); // wave3-B4
    this.emit("agent.interaction.responded", ex, {
      id: requestId, kind: response.kind, ...(response.kind === "approval" ? { decision: response.decision } : {}),
    }, { actor: { type: "human", identity: by } });
    return { ok: true };
  }
  // ───────── wave3-B4: approval expiry ─────────
  /** review fix: an answered or withdrawn approval stops its timer at once, instead of holding it until the attempt ends. */
  private stopApprovalClock(executionId: string, requestId: string) {
    const clocks = this.approvalClocks.get(executionId);
    const clock = clocks?.get(requestId);
    if (clock?.timer) clearTimeout(clock.timer);
    clocks?.delete(requestId);
  }
  private stopApprovalClocks(executionId: string) {
    for (const clock of this.approvalClocks.get(executionId)?.values() ?? []) if (clock.timer) clearTimeout(clock.timer);
    this.approvalClocks.delete(executionId);
  }
  /** Stamps an approval with its expiry (the scoped timeout, capped at the attempt's limit) and arms its timer. */
  private startApprovalClock(ex: ExecutionAttempt, live: Live, request: Extract<AgentInteraction, { kind: "approval" }>, attemptEnds: number) {
    const minutes = this.d.approvalTimeoutMinutes?.(ex.initiativeId) ?? DEFAULT_APPROVAL_TIMEOUT_MINUTES;
    const expiresAt = Math.min(Date.now() + minutes * 60_000, attemptEnds);
    let clocks = this.approvalClocks.get(ex.executionId);
    if (!clocks) this.approvalClocks.set(ex.executionId, clocks = new Map());
    const timer = setTimeout(() => { void this.expireApproval(ex.executionId, request.id); }, Math.max(0, expiresAt - Date.now()));
    clocks.set(request.id, { expiresAt, timer });
    live.timers.push(timer);
    return { ...request, expiresAt: new Date(expiresAt).toISOString() };
  }

  /**
   * Refuses an approval nobody answered in time: the agent hears a rejection and continues or ends its turn, and the ledger
   * records why. An approval the harness no longer holds (answered or withdrawn meanwhile) is left as it is.
   */
  private async expireApproval(executionId: string, requestId: string) {
    const clocks = this.approvalClocks.get(executionId);
    const clock = clocks?.get(requestId);
    const ex = this.d.store.state.executions[executionId];
    const live = this.live.get(executionId);
    if (!clock || clock.settling || !ex) return;
    if (ex.state !== "Running" || !live?.session || live.cancelled) { clocks!.delete(requestId); return; }
    clock.settling = true;
    try {
      if (live.harness.respond) await live.harness.respond(live.session, requestId, { kind: "approval", decision: "deny" });
      else await live.harness.respondToApproval(requestId, "deny");
    } catch {
      clocks!.delete(requestId);
      return;
    }
    clocks!.delete(requestId);
    this.recordExpiry(ex, requestId, new Date(clock.expiresAt).toISOString());
  }

  private recordExpiry(ex: ExecutionAttempt, requestId: string, expiresAt: string) {
    this.emit("agent.interaction.expired", ex, { id: requestId, kind: "approval", decision: "deny", reason: APPROVAL_EXPIRED_REASON, expiresAt },
      { actor: { type: "system", identity: "approval-expiry" } });
  }

  /** The recorded expiry of one request, from the ledger, so a late answer is refused after a restart too. */
  private expiredApproval(executionId: string, requestId: string) {
    const found = this.d.ledger.query({ executionId, type: "agent.interaction.expired" })
      .find(e => (e.payload as { id?: unknown } | undefined)?.id === requestId);
    return found ? found.payload as { id: string; expiresAt?: string } : undefined;
  }

  /** Restart: approvals of an attempt the controller lost that were already past their expiry are recorded as expired. */
  private expireOverdue(ex: ExecutionAttempt) {
    const open = new Map<string, string>();
    for (const e of this.d.ledger.query({ executionId: ex.executionId })) {
      const p = (e.payload ?? {}) as { id?: unknown; kind?: unknown; expiresAt?: unknown };
      if (typeof p.id !== "string") continue;
      if (e.eventType === "agent.approval.requested" && p.kind === "approval" && typeof p.expiresAt === "string") open.set(p.id, p.expiresAt);
      else if (["agent.interaction.responded", "agent.interaction.expired", "agent.interaction.resolved"].includes(e.eventType)) open.delete(p.id);
    }
    for (const [id, expiresAt] of open) if (Date.parse(expiresAt) <= Date.now()) this.recordExpiry(ex, id, expiresAt);
  }

  /** Save only complete, fenced worker snapshots. The controller checkout can still be at the original baseline. */
  async checkpointRemote(executionId: string) {
    const live = this.live.get(executionId);
    const ex = this.d.store.state.executions[executionId];
    if (!live?.runtime || !live.lease || !(live.runtimeAdapter instanceof PullRuntimeAdapter) || ex?.state !== "Running") return;
    const wp = this.d.store.state.plans[ex.planId].packages.find(p => p.metadata.id === ex.workPackageId);
    if (!wp || wp.spec.output === "report" || !ex.sourceBaseline) return;
    const { artifact } = await live.runtimeAdapter.checkpoint(live.runtime);
    if (this.live.get(executionId) !== live || ex.state !== "Running" || live.cancelled) return;
    this.d.leases.assertValid(live.lease.leaseId, live.lease.fencingToken);
    const diff = this.d.artifacts.get(artifact.uri)?.toString("utf8");
    if (diff === undefined || diff === this.d.store.state.checkpoints[ex.checkpointRef ?? ""]?.currentDiff) return;
    const checkpoint = this.makeCheckpoint(ex, wp, ex.sourceBaseline, diff, live.lease.environmentDigest);
    this.d.store.mutate(s => {
      s.checkpoints[checkpoint.checkpointId] = checkpoint;
      ex.checkpointRef = checkpoint.checkpointId;
    });
    this.emit("agent.checkpoint.created", ex, { checkpointId: checkpoint.checkpointId, reason: "remote snapshot" }, { artifactRefs: [artifact.uri] });
  }

  runnerLost(executionId: string) {
    const live = this.live.get(executionId);
    const ex = this.d.store.state.executions[executionId];
    if (!live?.runtime || !live.lease || !(live.runtimeAdapter instanceof PullRuntimeAdapter) || ex?.state !== "Running") return;
    const reason = "runner disconnected";
    live.runtimeAdapter.abandon(live.runtime);
    this.live.delete(executionId);
    live.timers.forEach(clearTimeout);
    this.stopApprovalClocks(executionId);
    void this.closeTools(live).catch(() => {});
    this.d.store.mutate(s => {
      const lease = s.leases[live.lease!.leaseId];
      if (lease?.status === "active") lease.status = "superseded";
      const key = packageKey(ex.planId, ex.workPackageId);
      s.fencing[key] = (s.fencing[key] ?? 0) + 1;
    });
    const env = this.d.store.state.environments[ex.environmentId ?? ""];
    if (env?.state === "Running") {
      this.envTo(env, "Releasing", reason);
      this.envTo(env, "Released", reason);
    }
    this.exTo(ex, "Interrupted", { error: reason });
    this.wpForce(ex.planId, ex.workPackageId, "Interrupted", reason);
    this.emit("agent.execution.interrupted", ex, { reason, checkpoint: ex.checkpointRef });
  }

  async cancel(executionId: string) {
    const ex = this.d.store.state.executions[executionId]; const live = this.live.get(executionId);
    if (!ex) throw new Error("unknown execution");
    if (live) { live.cancelled = true; live.build?.abort(); }
    await this.closeTools(live); // wave3-A
    if (!live?.session) { if (!EXEC_TERMINAL.includes(ex.state)) { this.exTo(ex, "Cancelled"); this.wpForce(ex.planId, ex.workPackageId, "Cancelled"); } return ex; }
    this.emit("agent.execution.interrupted", ex, { reason: "cancel requested" }, { actor: { type: "human", identity: "studio-user" } });
    await live.harness.cancel(live.session);
    return ex;
  }
  async resume(executionId: string, harness?: HarnessId) {
    const ex = this.d.store.state.executions[executionId];
    if (!ex) throw new Error("unknown execution");
    if (!EXEC_TERMINAL.includes(ex.state)) throw new Error("execution still active");
    const { briefRevision, briefVariant, ...options } = ex.dispatchOptions ?? {};
    return this.dispatch(ex.planId, ex.workPackageId, { ...options, harness: harness ?? ex.harness, checkpointId: ex.checkpointRef, force: true,
      ...(briefRevision !== undefined && { brief: { revision: briefRevision, variant: briefVariant } }) });
  }

  private async handleAgentExpansion(ex: ExecutionAttempt, e: AgentEvent, wsPath: string) {
    const data = (e.data ?? {}) as { capability: string; reason?: string };
    try {
      const out = await this.expand(ex.executionId, { executionId: ex.executionId, environmentRevision: this.d.store.state.environments[ex.environmentId!].revision, operation: "environment.expand", requirement: { capability: data.capability, reason: data.reason ?? e.text ?? "agent request" } });
      if (out.decision === "applied") writeFileSync(join(wsPath, ".devstudio", "expansion-granted"), JSON.stringify(out));
    } catch (err: any) { this.emit("environment.expansion.failed", ex, { error: err.message }); }
  }

  // wave3-B2: what Studio's request tools may do for one attempt (packages/studio-tools/handlers.ts). An expansion request goes
  // through the same policy as the fixture's expansion event: a change the policy can make live gives the environment its next
  // revision and the run continues; anything else becomes a plan change, for a new plan revision and a new attempt.
  private toolRequests(ex: ExecutionAttempt, wsPath: string, live: Live): ToolRequestServices {
    const planChange = "This needs the capability in a new plan revision, and a new attempt runs with it.";
    return { store: this.d.store, inFlight: id => this.requestedExpansions.has(id),
      expand: record => {
        if (live.runtimeAdapter instanceof PullRuntimeAdapter) return { outcome: "pending", resolution: "plan-change", reason: `A pull runner cannot change a running environment. ${planChange}` };
        if (live.envRequest?.workPackage?.spec.output === "report") return { outcome: "refused", resolution: "denied", reason: "A read-only review cannot widen its environment." };
        const env = this.d.store.state.environments[ex.environmentId ?? ""];
        if (!env || !live.envRequest) return { outcome: "refused", resolution: "denied", reason: "This attempt has no active environment." };
        this.requestedExpansions.add(record.id);
        const settle = (outcome: "accepted" | "pending" | "refused", expansion: Partial<NonNullable<typeof record.expansion>>, reason?: string) =>
          this.d.store.mutate(() => {
            record.outcome = outcome;
            record.expansion = { ...record.expansion!, ...expansion };
            if (reason) record.reason = reason.slice(0, 500); else delete record.reason;
            record.updatedAt = nowIso();
          });
        void this.expand(ex.executionId, { executionId: ex.executionId, environmentRevision: env.revision, operation: "environment.expand",
          requirement: { capability: record.expansion!.capability, reason: `${record.summary} (request ${record.id})` } })
          .then(out => {
            const replan = out.decision === "approval-required" || out.steps.some(s => s.step === "apply" && !s.ok);
            if (out.decision === "applied") {
              settle("accepted", { resolution: "applied", environmentRevision: out.newRevision, steps: out.steps });
              writeFileSync(join(wsPath, ".devstudio", "expansion-granted"), JSON.stringify({ decision: out.decision, newRevision: out.newRevision, steps: out.steps }));
            } else if (replan) settle("pending", { resolution: "plan-change", steps: out.steps }, `${out.decision === "approval-required" ? "Environment policy needs a person's approval." : "The running environment cannot add it in place."} ${planChange}`);
            else settle("refused", { resolution: "denied", steps: out.steps }, out.steps.filter(s => !s.ok).map(s => s.detail).join("; ") || "Environment policy refused it.");
          })
          .catch((err: any) => {
            settle("refused", { resolution: "denied" }, String(err?.message ?? err));
            this.emit("environment.expansion.failed", ex, { error: String(err?.message ?? err), requestId: record.id });
          })
          .finally(() => this.requestedExpansions.delete(record.id));
        return { outcome: "pending" };
      } };
  }

  async expand(executionId: string, req: import("../contracts/index.ts").EnvironmentExpansionRequest) {
    const ex = this.d.store.state.executions[executionId];
    const env = this.d.store.state.environments[ex?.environmentId ?? ""];
    const live = this.live.get(executionId);
    if (!ex || !env || !live?.envRequest) throw new Error("execution has no active environment");
    if (live.runtimeAdapter instanceof PullRuntimeAdapter) throw new Error("remote live expansion requires a revised plan");
    if (live.envRequest.workPackage?.spec.output === "report") throw new Error("reports cannot expand execution permissions");
    this.emit("environment.expansion.requested", ex, req, { actor: { type: "agent", identity: executionId, harness: ex.harness } });
    const out = await expandEnvironment(this.d.factory, env, req, live.envRequest);
    if (out.decision === "recompiled") return { ...out, decision: "denied", steps: [...out.steps,
      { step: "apply", ok: false, detail: "live runtime replacement is unavailable; include the capability in the next plan" }] };
    if (out.decision === "applied" && out.compiled) {
      live.envRequest = { ...live.envRequest, extra: out.compiled.requirements.filter((r) => r.source?.kind === "expansion") };
      this.d.store.mutate(() => { env.revision = out.newRevision!; env.compiled = out.compiled!; env.revisions.push({ revision: out.newRevision!, digest: out.compiled!.lock!.environmentDigest, reason: `expansion: ${req.requirement.capability} — ${req.requirement.reason}`, at: nowIso() }); });
      this.emit("environment.revised", ex, { revision: out.newRevision, decision: out.decision, steps: out.steps });
    } else this.emit("environment.expansion.denied", ex, { decision: out.decision, steps: out.steps });
    return out;
  }

  // ───────── restart reconciliation (§48) ─────────
  async reconcile(): Promise<string[]> {
    await Promise.all([...this.live.values()].map(live => this.closeTools(live))); // wave3-A
    const notes: string[] = [];
    this.d.store.mutate((s) => { s.meta.restarts += 1; s.meta.lastStart = nowIso(); });
    for (const ex of Object.values(this.d.store.state.executions)) {
      if (EXEC_TERMINAL.includes(ex.state)) continue;
      this.expireOverdue(ex); // wave3-B4
      let alive = false;
      if (ex.pid && ex.pid > 0) { try { process.kill(ex.pid, 0); alive = true; } catch { /* dead */ } }
      if (alive) { try { process.kill(-ex.pid!, "SIGTERM"); } catch { /* */ } }
      // fence out any zombie: supersede its lease
      if (ex.leaseId) this.d.store.mutate((s) => { const l = s.leases[ex.leaseId!]; if (l && l.status === "active") l.status = "superseded"; s.fencing[packageKey(ex.planId, ex.workPackageId)] = (s.fencing[packageKey(ex.planId, ex.workPackageId)] ?? 0) + 1; });
      // capture whatever the agent left on disk into a portable checkpoint
      const wsPath = ex.workspaceId ? resolve(dirname(this.d.store.path), "workspaces", ex.workspaceId) : undefined;
      const plan = this.d.store.state.plans[ex.planId]; const wp = plan?.packages.find((p) => p.metadata.id === ex.workPackageId);
      const received = ex.placement?.runtime === "remote" && ex.checkpointRef && this.d.store.state.checkpoints[ex.checkpointRef];
      if (!received && wsPath && existsSync(wsPath) && wp) {
        const g = await import("../common/fsutil.ts");
        const wpBase = ex.sourceBaseline ?? wp.spec.repositories[0].baseline;
        const hasBase = (await g.git(wsPath, "cat-file", "-e", `${wpBase}^{commit}`)).code === 0;
        const base = hasBase ? wpBase : (await g.git(wsPath, "rev-list", "--max-parents=0", "HEAD")).stdout.trim().split("\n")[0];
        await g.git(wsPath, ...STAGE_ALL);
        const diff = (await g.git(wsPath, "diff", "--cached", "--binary", base, "--", ".", ":(exclude).devstudio")).stdout;
        const ck = this.makeCheckpoint(ex, wp, base, diff, this.d.store.state.environments[ex.environmentId ?? ""]?.compiled?.lock?.environmentDigest ?? "", "controller restart");
        this.d.store.mutate((s) => { s.checkpoints[ck.checkpointId] = ck; ex.checkpointRef = ck.checkpointId; });
      }
      const env = this.d.store.state.environments[ex.environmentId ?? ""];
      if (env?.runtimeId && env.compiled?.physicalPlan?.runtime === "docker" && this.d.isLocalRunner(env.compiled.physicalPlan.runnerId)) {
        await this.d.runtimes.docker?.release({ runtimeId: env.runtimeId, runtime: "docker", workspacePath: wsPath ?? "", env: {} });
      }
      if (env && !["Released", "Blocked"].includes(env.state)) this.d.store.mutate(() => { env.history.push({ at: nowIso(), from: env.state, to: "Released", note: "reconciled after controller restart" }); env.state = "Released"; });
      this.exTo(ex, "Interrupted", { error: `controller restart (process ${alive ? "terminated" : "not found"})` });
      this.wpForce(ex.planId, ex.workPackageId, "Interrupted", "controller restart");
      this.emit("agent.execution.interrupted", ex, { reason: "controller restart reconciliation", checkpoint: ex.checkpointRef });
      notes.push(`${ex.executionId} (${ex.workPackageId}) → Interrupted; resumable from ${ex.checkpointRef ?? "baseline"}`);
    }
    for (const l of this.d.leases.sweep()) notes.push(`lease ${l.leaseId} expired`);
    for (const n of reconcileToolRequests(this.d.store)) notes.push(`tool request ${n}`); // wave3-B2
    return notes;
  }

  activeCount() { return this.live.size; }
}
