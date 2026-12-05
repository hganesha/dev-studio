import { constants, existsSync, linkSync, lstatSync, mkdtempSync, openSync, closeSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { IntegrationBatch, DeliveryGroup, DeliveryRecord, ExecutionEvidence, Repository, WorkPackageState } from "../contracts/index.ts";
import { checkedGit, ensureDir, git } from "../common/fsutil.ts";
import { digestOf, newId, nowIso } from "../common/canonical.ts";
import { packageKey, refreshInitiativeDelivery, type OperationalStore } from "../persistence/store.ts";
import type { EventLedger } from "../evidence-ledger/ledger.ts";
import type { ArtifactStore } from "../artifact-store/cas.ts";
import type { VerifyTree } from "../verification-engine/runtime.ts";
import { changeVerifiers } from "../verification-engine/comparison.ts";
import { validateScope } from "../verification-engine/verify.ts";
import type { PullRequestPublisher, PullRequestTarget } from "./github.ts";
import { approvedPlanDigest } from "../planning-engine/supervisor.ts";
import { matchesAny } from "../common/glob.ts";
import { scopeIn } from "../common/scope.ts";
import { NpmPublisher, tokenVariable, type PackagePublisher, type PublishTarget } from "./registry.ts";
import type { SecretSource } from "../persistence/secrets.ts";

/** Resolves the registry token for one publish target and the environment and runner its steps ran on. */
export type RegistryTokenResolver = (target: PublishTarget, scope: { environmentId?: string; runnerId?: string }) => { value: string; source: SecretSource } | undefined;
const sourceWords = (source: SecretSource) => source.kind === "server-env" ? `the server variable ${source.id}` : `the ${source.kind} ${source.id} secret`;
import { buildComposite, inSharedWorkspace, type CompositeMember } from "../workspace-manager/composite.ts";

export type IntegrationStrategy = Exclude<DeliveryRecord["strategy"], "findings-report">;

export class IntegrationEngine {
  private busy = new Set<string>();
  private groupsBusy = new Set<string>();
  constructor(private store: OperationalStore, private ledger: EventLedger, private artifacts: ArtifactStore, private verify: VerifyTree, private pullRequests?: PullRequestPublisher, private packages: PackagePublisher = new NpmPublisher(),
    /** The registry token for a publish, resolved at the point of use (environment → runner → server variable). See SecretStore.resolve. */
    private registryToken: RegistryTokenResolver = (target) => { const variable = tokenVariable(target); return process.env[variable] ? { value: process.env[variable]!, source: { kind: "server-env", id: variable } } : undefined; }) {}

  enqueue(initiativeId: string, changeSetIds: string[]): IntegrationBatch {
    if (!changeSetIds.length || new Set(changeSetIds).size !== changeSetIds.length) throw new Error("batch requires distinct change sets");
    const key = `integration:${initiativeId}:${[...changeSetIds].sort().join(",")}`;
    return this.store.mutate(s => {
      const id = s.idempotency[key] ??= newId("BATCH");
      return s.batches[id] ??= { id, initiativeId, changeSetIds, state: "queued", steps: [], createdAt: nowIso() };
    });
  }

  private origin(id: string, initiativeId: string) {
    const s = this.store.state;
    const change = s.changeSets[id];
    // a change that came out of a shared workspace is one repository's share of a larger result; the evidence vouches for the whole
    const whole = change?.derivedFrom ? s.changeSets[change.derivedFrom] : change;
    const execution = s.executions[change?.executionId];
    const plan = s.plans[execution?.planId];
    const planned = plan?.packages.find(w => w.metadata.id === change?.workPackageId);
    // the directories the run actually used say where each repository's scope lives, whatever the plan recorded
    const used = execution?.workspaceMembers;
    const wp = planned && used && planned.spec.repositories.length > 1
      ? { ...planned, spec: { ...planned.spec, repositories: planned.spec.repositories.map(r => ({ ...r, dir: used.find(m => m.repositoryId === r.id)?.dir ?? r.dir })) } }
      : planned;
    if (!wp || !plan.approved || !change.commit || !whole?.commit || !execution.workspaceId || execution.initiativeId !== initiativeId ||
        execution.state !== "Succeeded" || !execution.evidenceRef || execution.changeSetId !== whole.id || whole.executionId !== change.executionId ||
        s.packageStates[packageKey(plan.id, wp.metadata.id)]?.state !== "IntegrationQueued") {
      throw new Error("missing queued, verified change set");
    }
    if (plan.approvedDigest && approvedPlanDigest(plan) !== plan.approvedDigest) throw new Error("approved plan content changed");
    const repo = s.repositories[change.repositoryId ?? wp.spec.repositories[0].id];
    if (!repo || !wp.spec.repositories.some(r => r.id === repo.id)) throw new Error("the change belongs to a repository that is not part of this step");
    if (repo.readOnly || wp.spec.output === "report") throw new Error("report-only work cannot be integrated");
    const environment = s.environments[execution.environmentId ?? ""];
    const evidence = this.artifacts.getJson<ExecutionEvidence>(execution.evidenceRef);
    if (!evidence?.acceptanceValidation.passed || !evidence.scopeValidation.passed || evidence.executionId !== execution.executionId ||
        evidence.resultCommit !== whole.commit || evidence.sourceBaseline !== whole.baseline ||
        evidence.environmentDigest !== environment?.compiled?.lock?.environmentDigest ||
        environment?.runtimeImageId && evidence.imageDigest !== environment.runtimeImageId ||
        digestOf(evidence.serviceImageDigests ?? {}) !== digestOf(environment?.runtimeServiceImages ?? {})) throw new Error("change set does not match verified evidence");
    const workspaces = join(dirname(this.store.path), "workspaces");
    const workspace = change.derivedFrom ? join(workspaces, `${execution.workspaceId}.members`, change.memberDir ?? "") : join(workspaces, execution.workspaceId);
    return { change, whole, execution, wp, repo, environment: environment!, workspace };
  }

  /** Every repository's share of a shared-workspace step has to be delivered before the step counts as delivered. */
  private partsDelivered(change: { id: string; derivedFrom?: string }) {
    if (!change.derivedFrom) return true;
    const s = this.store.state;
    return Object.values(s.changeSets).filter(part => part.derivedFrom === change.derivedFrom)
      .every(part => Object.values(s.batches).some(batch => batch.changeSetIds.includes(part.id) && batch.state === "published"));
  }

  /** A checkout that contains `commit` of a repository: a snapshot, an integration candidate, or the repository itself. */
  private async locate(repositoryId: string, commit: string): Promise<string> {
    const s = this.store.state;
    const candidates = [
      ...Object.values(s.snapshots).filter(x => x.repositoryId === repositoryId && x.commitSha === commit && x.sourcePath).map(x => x.sourcePath!),
      ...Object.values(s.batches).filter(b => b.repositoryId === repositoryId && (b.validatedHead === commit || b.acceptedHead === commit) && b.candidatePath).map(b => b.candidatePath!),
      ...Object.values(s.batches).filter(b => b.destinationRepositoryId === repositoryId && (b.validatedHead === commit || b.acceptedHead === commit) && b.candidatePath).map(b => b.candidatePath!),
      s.repositories[repositoryId]?.path,
    ].filter(Boolean) as string[];
    for (const path of candidates) if (existsSync(path) && (await git(path, "cat-file", "-e", `${commit}^{commit}`)).code === 0) return path;
    throw new Error(`the code of ${s.repositories[repositoryId]?.name ?? repositoryId} at ${commit.slice(0, 8)} is no longer available to check against`);
  }

  /**
   * How a step is checked on the combined tree. An ordinary step is checked in the repository on its own. A step that built against
   * another repository's code is checked the same way, in a shared workspace: this repository at the candidate, the step's other
   * repositories as the step left them, and mounted upstream code as it was integrated.
   */
  private async checkOn(item: ReturnType<IntegrationEngine["origin"]>, final: Map<string, { commit: string; sourcePath: string }>): Promise<{ source: string; commit: string; command?: string; cleanup?: string }> {
    const { wp, execution, repo, whole } = item;
    const recorded = execution.workspaceMembers;
    const own = final.get(repo.id);
    if (!recorded?.length) return { source: own!.sourcePath, commit: own!.commit, command: wp.spec.verifyCommand };
    const s = this.store.state;
    const parts = Object.values(s.changeSets).filter(part => part.derivedFrom === whole.id);
    const members: CompositeMember[] = [];
    for (const member of recorded) {
      const prepared = final.get(member.repositoryId);
      if (prepared) { members.push({ ...member, commit: prepared.commit, sourcePath: prepared.sourcePath }); continue; }
      const sibling = member.access === "write" ? parts.find(part => part.repositoryId === member.repositoryId) : undefined;
      members.push(sibling
        ? { ...member, commit: sibling.commit!, sourcePath: join(dirname(this.store.path), "workspaces", `${execution.workspaceId}.members`, sibling.memberDir ?? member.dir) }
        : { ...member, sourcePath: await this.locate(member.repositoryId, member.commit) });
    }
    const path = join(ensureDir(join(dirname(this.store.path), "integration")), `check-${newId("CHK")}`);
    const built = await buildComposite(path, members);
    const command = inSharedWorkspace(wp, { repositoryId: repo.id, commit: built.commit }, members).spec.verifyCommand;
    return { source: built.path, commit: built.commit, command, cleanup: path };
  }

  /**
   * Before a group publishes anything: a step that changed several repositories is checked once more with every one of its
   * repositories exactly as it is about to be delivered, so work from other steps in those repositories cannot break the pair unnoticed.
   */
  private async crossCheck(group: DeliveryGroup): Promise<string | undefined> {
    const s = this.store.state;
    const batches = group.batchIds.map(id => s.batches[id]).filter(b => b?.state === "validated" && b.candidatePath && b.validatedHead);
    const final = new Map(batches.map(b => [b.repositoryId!, { commit: b.validatedHead!, sourcePath: b.candidatePath! }]));
    const seen = new Set<string>();
    for (const batch of batches) {
      for (const id of batch.changeSetIds) {
        const change = s.changeSets[id];
        if (!change?.derivedFrom || seen.has(change.derivedFrom)) continue;
        seen.add(change.derivedFrom);
        const touched = batches.filter(b => b.changeSetIds.some(other => s.changeSets[other]?.derivedFrom === change.derivedFrom));
        if (touched.length < 2) continue; // one repository's share is already checked against the step's other code
        const item = this.origin(id, batch.initiativeId);
        const check = await this.checkOn(item, final);
        try {
          if (!check.command) continue;
          const outcome = await this.verify(check.source, check.commit, item.environment, check.command);
          const evidence = this.artifacts.putJson({ groupId: group.id, executionId: item.execution.executionId, command: check.command,
            environmentDigest: item.environment.compiled.lock!.environmentDigest, ...outcome });
          const detail = `${item.wp.metadata.id}: combined check across ${touched.map(b => this.repositoryName(b)).join(" and ")}: exit ${outcome.code} (${evidence.uri})`;
          this.store.mutate(() => { for (const b of touched) b.steps.push({ step: "validate", ok: outcome.code === 0, detail, at: nowIso() }); });
          if (outcome.code) return `${item.wp.spec.title} does not pass its checks with ${touched.map(b => this.repositoryName(b)).join(" and ")} combined as they will be delivered`;
        } finally { if (check.cleanup) rmSync(check.cleanup, { recursive: true, force: true }); }
      }
    }
    return undefined;
  }

  /**
   * Integrate one batch and publish it. With `holdBeforePublish` the batch stops once it is validated and its delivery is prepared
   * (nothing leaves this machine); calling `process` again later publishes exactly that validated tree.
   */
  async process(batchId: string, strategyOverride?: IntegrationStrategy, opts: { holdBeforePublish?: boolean } = {}) {
    const s = this.store.state;
    const batch = s.batches[batchId];
    if (!batch) throw new Error("unknown batch");
    if (batch.state === "published") return batch;
    if (batch.state === "rolled-back") this.forgetCandidate(batch); // an undone delivery starts over from the accepted head
    const items = batch.changeSetIds.map(id => this.origin(id, batch.initiativeId));
    const { repo } = items[0];
    if (items.some(i => i.repo.id !== repo.id || i.execution.planId !== items[0].execution.planId)) throw new Error("batch spans repositories or plan revisions");
    const pinned = items[0].wp.spec.target;
    if (items.some(item => digestOf(item.wp.spec.target) !== digestOf(pinned))) throw new Error("batch spans task destinations");
    const destination = pinned ? s.repositories[pinned.repositoryId] : repo;
    if (!destination || destination.readOnly) throw new Error("delivery destination is unavailable or read-only");
    const defaultStrategy = destination.kind === "git" ? "local-commit" : "patch-bundle";
    const strategy = strategyOverride ?? batch.pendingDelivery?.strategy ?? batch.deliveryStrategy ?? defaultStrategy;
    if (strategy !== "patch-bundle" && strategy !== "local-commit" && strategy !== "pull-request") throw new Error("unknown integration delivery strategy");
    if (pinned && strategy !== defaultStrategy) throw new Error("delivery strategy must match the approved task destination");
    if (strategy !== "patch-bundle" && destination.kind !== "git") throw new Error("branch publication requires a Git repository");
    if (strategy === "pull-request" && !this.pullRequests) throw new Error("pull-request publisher is unavailable");
    const branch = pinned?.branch ?? `devstudio/delivery/${batch.initiativeId.toLowerCase()}`;
    const lock = strategy === "local-commit" && pinned ? JSON.stringify([destination.id, branch]) : JSON.stringify([batch.initiativeId, repo.id]);
    if (this.busy.has(lock)) throw new Error("another batch is integrating for this repository");
    const sameDestination = (b: IntegrationBatch) => pinned && strategy === "local-commit"
      ? b.destinationRepositoryId === destination.id && b.destinationBranch === branch : b.repositoryId === repo.id;
    // a validated batch of a group that stopped with nothing delivered only waits for that group to be retried; it must not
    // block newer work for the same place, so it goes back to the queue (a retry of its group prepares it again)
    for (const b of Object.values(s.batches)) {
      const stopped = b.groupId && b.groupId !== batch.groupId ? s.deliveryGroups[b.groupId] : undefined;
      if (stopped && (stopped.state === "failed" || stopped.state === "rolled-back") && !this.groupsBusy.has(stopped.id) &&
          b.id !== batch.id && b.initiativeId === batch.initiativeId && b.state === "validated" && !b.pendingDelivery?.undo && sameDestination(b)) {
        this.forgetCandidate(b, "queued");
      }
    }
    const validatedPeers = Object.values(s.batches).filter(b => b.id !== batch.id && b.initiativeId === batch.initiativeId &&
      b.state === "validated" && sameDestination(b));
    // batches of one delivery group are prepared together; a later one builds on an earlier one that is still held back
    const order = batch.groupId ? s.deliveryGroups[batch.groupId]?.batchIds ?? [] : [];
    if (validatedPeers.some(b => !batch.groupId || b.groupId !== batch.groupId)) throw new Error("another validated batch must finish publication first");
    const heldPeer = validatedPeers.filter(b => order.indexOf(b.id) >= 0 && order.indexOf(b.id) < order.indexOf(batch.id)).at(-1);
    this.busy.add(lock);
    const step = (name: IntegrationBatch["steps"][number]["step"], ok: boolean, detail: string) =>
      this.store.mutate(() => batch.steps.push({ step: name, ok, detail, at: nowIso() }));
    let scratch: string | undefined;
    try {
      const delivered = Object.values(s.deliveries).filter(delivery => {
        const accepted = s.batches[delivery.batchId ?? ""];
        if (delivery.outcome !== "created" || accepted?.initiativeId !== batch.initiativeId) return false;
        if (pinned && strategy === "local-commit") return accepted.destinationRepositoryId === destination.id && accepted.destinationBranch === branch;
        return (accepted.repositoryId ?? this.legacyRepository(accepted)) === repo.id;
      });
      const previous = delivered.at(-1);
      const previousBatch = heldPeer ?? s.batches[previous?.batchId ?? ""];
      const expectedLocal = delivered.filter(d => d.strategy === "local-commit").at(-1)?.ref?.split("@")[1] ?? pinned?.expectedHead;
      let delivery = batch.pendingDelivery;
      if (delivery && delivery.strategy !== strategy) throw new Error("validated batch must publish with its original strategy");
      if (!delivery) {
        const legacyRef = previous?.ref?.split("@")[1];
        const base = previousBatch?.acceptedHead ?? previousBatch?.validatedHead ?? legacyRef ?? pinned?.baseHead ?? items[0].change.baseline;
        this.store.mutate(() => {
          batch.state = "integrating"; batch.steps = []; batch.repositoryId = repo.id; batch.baseHead = base; batch.deliveryStrategy = strategy;
          if (pinned) {
            batch.destinationRepositoryId = destination.id;
            batch.destinationBranch = strategy === "local-commit" ? branch : undefined;
          }
        });
        scratch = mkdtempSync(join(ensureDir(join(dirname(this.store.path), "integration")), batch.id + "-"));
        await checkedGit(scratch, "init", "-q");
        const basePath = previousBatch?.candidatePath ?? (legacyRef || pinned?.baseHead ? destination.path : items[0].workspace);
        await checkedGit(scratch, "fetch", "-q", basePath, base);
        await checkedGit(scratch, "checkout", "-q", "--detach", base);
        step("collect", true, items.map(i => i.change.id).join(", "));
        step("verify", true, "verified execution and plan ownership");
        step("reconcile", true, base);
        for (const { change, workspace, wp, execution } of items) {
          await checkedGit(scratch, "fetch", "-q", workspace, change.commit!);
          const pick = await git(scratch, "-c", "user.name=devstudio-integration", "-c", "user.email=integration@devstudio.local", "cherry-pick", "-x", change.commit!);
          if (pick.code) {
            step("integrate", false, pick.stderr);
            this.store.mutate(() => {
              batch.state = "conflict";
              this.advancePackage(execution.planId, wp.metadata.id, "RepairRequired", "merge conflict in candidate tree");
            });
            return batch;
          }
        }
        const head = await checkedGit(scratch, "rev-parse", "HEAD");
        step("integrate", true, head);
        const changed = await git(scratch, "diff", "--name-only", "--no-renames", "-z", base, head);
        if (changed.code) throw new Error(changed.stderr);
        const paths = changed.stdout.split("\0").filter(Boolean);
        const scope = { writable: items.flatMap(i => scopeIn(i.wp, i.repo.id).writable), protected: [] };
        const first = items[0].wp;
        const review = validateScope({ ...first, spec: { ...first.spec, scope } }, paths);
        const protectedPath = paths.find(path => !items.some(i => matchesAny(path, scopeIn(i.wp, i.repo.id).writable) &&
          !matchesAny(path, scopeIn(i.wp, i.repo.id).protected)));
        step("review", review.passed && !protectedPath, protectedPath ? `protected path: ${protectedPath}` : "combined path scope");
        if (!review.passed || protectedPath) throw new Error("combined tree failed scope review");
        for (const item of items) {
          const { environment, execution, change } = item;
          const mine = scopeIn(item.wp, item.repo.id);
          // acceptance checks look at this repository's change only, so they see its own scope
          const wp = item.wp.spec.repositories.length > 1 ? { ...item.wp, spec: { ...item.wp.spec, scope: mine, repositories: item.wp.spec.repositories.filter(r => r.id === item.repo.id) } } : item.wp;
          const check = await this.checkOn(item, new Map([[item.repo.id, { commit: head, sourcePath: scratch! }]]));
          try {
            const commands = check.command ? [check.command] : [];
            const workflows = wp.spec.acceptance.flatMap(id => changeVerifiers.has(id) ? [{ id, verify: changeVerifiers.get(id)! }] : []);
            if (!commands.length && !workflows.length) throw new Error(`missing aggregate check for ${wp.metadata.id}`);
            for (const command of commands) {
              const outcome = await this.verify(check.source, check.commit, environment, command);
              const evidence = this.artifacts.putJson({ batchId, head, executionId: execution.executionId, command,
                environmentDigest: environment.compiled.lock!.environmentDigest, ...outcome });
              step("validate", outcome.code === 0, `${wp.metadata.id}: exit ${outcome.code} (${evidence.uri})`);
              if (outcome.code) { this.store.mutate(() => { batch.state = "failed"; }); return batch; }
            }
            for (const workflow of workflows) {
              const result = await workflow.verify(wp, {
                source: scratch, baseline: change.baseline, candidate: head, artifacts: this.artifacts,
                run: (commit, command, overlay) => this.verify(scratch!, commit, environment, command, overlay),
              });
              step("validate", result.passed, `${wp.metadata.id} ${workflow.id}: ${result.detail}${result.evidence ? ` (${result.evidence.uri})` : ""}`);
              if (!result.passed) { this.store.mutate(() => { batch.state = "failed"; }); return batch; }
            }
          } finally { if (check.cleanup) rmSync(check.cleanup, { recursive: true, force: true }); }
        }
        const target = strategy === "pull-request" ? await this.pullRequests!.target(repo.path, { studioWorkspaceId: this.workspaceOf(batch.initiativeId) }) : undefined;
        delivery = await this.prepareDelivery(batch, scratch, head, base, strategy, branch, target);
        const publishing = items.filter(i => i.wp.spec.publish && (!i.wp.spec.publish.repositories || i.wp.spec.publish.repositories.includes(i.repo.id)));
        delivery.package = await this.preparePackage(publishing.map(i => i.wp.spec.publish!), scratch, publishing.map(i => i.execution.placement));
        this.store.mutate(() => {
          batch.state = "validated";
          batch.pendingDelivery = delivery;
          batch.validatedHead = head;
          batch.candidatePath = scratch;
        });
        scratch = undefined; // publication may be retried using this exact validated tree
      }
      if (opts.holdBeforePublish) return batch;
      const candidate = batch.candidatePath!;
      const head = await checkedGit(candidate, "rev-parse", "HEAD");
      if (head !== batch.validatedHead) throw new Error("validated head changed before publication");
      // what the destination looked like before we touch it is written down first, so a failed group can put it back (even after a restart)
      const remember = (undo: NonNullable<DeliveryRecord["undo"]>) => this.store.mutate(() => { delivery!.undo ??= undo; });
      if (delivery.strategy === "local-commit") {
        remember({ previousRef: expectedLocal });
        await this.publish(destination, candidate, delivery, head, expectedLocal);
      }
      if (pinned && delivery.strategy === "patch-bundle") {
        remember({ createdFile: !existsSync(join(destination.path, `${batch.id.toLowerCase()}.patch`)) });
        const destinationPath = this.publishPatch(destination, batch, delivery);
        this.store.mutate(() => { delivery!.destinationPath = destinationPath; });
      }
      if (delivery.strategy === "pull-request") {
        const target = delivery.pullRequest!;
        const [branch] = delivery.ref!.split("@");
        // the same GitHub repository: by its numeric ID when both deliveries know it (renames keep it), else by owner and name,
        // which GitHub compares without case
        const sameRepository = (pr: NonNullable<DeliveryRecord["pullRequest"]>) => pr.githubRepositoryId && target.githubRepositoryId
          ? pr.githubRepositoryId === target.githubRepositoryId
          : pr.owner.toLowerCase() === target.owner.toLowerCase() && pr.repository.toLowerCase() === target.repository.toLowerCase();
        const prior = delivered.filter(d => d.strategy === "pull-request" && d.pullRequest && sameRepository(d.pullRequest)).at(-1);
        remember({ previousRef: prior?.ref?.split("@")[1] });
        const expected = prior?.ref?.split("@")[1];
        if (batch.groupId && this.pullRequests!.push) {
          // in a group only the branch goes up now; the pull request (which notifies people) opens once every repository is in place
          await this.pullRequests!.push({ checkout: candidate, target, branch, head, expected });
        } else {
          const { created, ...request } = await this.pullRequests!.publish({ checkout: candidate, target, branch, head,
            expected, title: s.initiatives[batch.initiativeId]?.title ?? "Dev Studio delivery" });
          this.store.mutate(() => { Object.assign(target, request); delivery!.undo = { ...delivery!.undo, createdPullRequest: created }; });
        }
      }
      step("publish", true, delivery.detail);
      step("deliver", true, delivery.pullRequest?.url ?? delivery.ref ?? delivery.artifact!.uri);
      // in a group the packages go out together, after every repository has been delivered
      if (!batch.groupId) await this.publishPackage(batch, delivery, candidate);
      this.store.mutate(() => {
        batch.acceptedHead = head;
        batch.state = "published";
        batch.pendingDelivery = undefined;
        s.deliveries[delivery.id] = delivery;
        for (const { execution, wp, change } of items) {
          if (!this.partsDelivered(change)) continue; // the step's other repositories are still to be delivered
          this.advancePackage(execution.planId, wp.metadata.id, "Integrated", "integration batch validated");
          this.advancePackage(execution.planId, wp.metadata.id, "Delivered", "delivery recorded");
        }
        refreshInitiativeDelivery(s, items[0].execution.planId);
      });
      this.ledger.emitEvent({ eventType: "integration.completed", initiativeId: batch.initiativeId, payload: { batchId, head } });
      if (delivery.pullRequest?.url) this.ledger.emitEvent({ eventType: "delivery.pr.created", initiativeId: batch.initiativeId,
        payload: { batchId, head, pullRequest: delivery.pullRequest } });
      return batch;
    } catch (err) {
      if (batch.state !== "validated" && !batch.acceptedHead) this.store.mutate(() => { batch.state = "failed"; });
      throw err;
    } finally {
      this.busy.delete(lock);
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    }
  }

  // ───────── delivery groups: several repositories delivered all-or-nothing ─────────

  /** Register (or find) the group for this exact set of batches and stamp it on each batch. Same batches, same group. */
  group(initiativeId: string, batchIds: string[], strategy?: IntegrationStrategy): DeliveryGroup {
    if (!batchIds.length || new Set(batchIds).size !== batchIds.length) throw new Error("a delivery group requires distinct batches");
    const s = this.store.state;
    for (const id of batchIds) if (s.batches[id]?.initiativeId !== initiativeId) throw new Error("unknown batch for this initiative");
    if (strategy && !["patch-bundle", "local-commit", "pull-request"].includes(strategy)) throw new Error("unknown integration delivery strategy");
    const key = `delivery-group:${initiativeId}:${[...batchIds].sort().join(",")}`;
    return this.store.mutate(state => {
      const id = state.idempotency[key] ??= newId("DGRP");
      const now = nowIso();
      const group = state.deliveryGroups[id] ??= { id, initiativeId, batchIds: [...batchIds], state: "preparing", detail: "", createdAt: now, updatedAt: now };
      if (strategy) group.strategy = strategy;
      for (const batchId of batchIds) state.batches[batchId].groupId = id;
      return group;
    });
  }

  private setGroup(group: DeliveryGroup, patch: Partial<DeliveryGroup>) {
    this.store.mutate(() => { Object.assign(group, patch, { updatedAt: nowIso() }); });
  }

  /** The repository a batch belongs to, by the name the person registered it under. */
  /** The Studio workspace of a task: its project's (legacy tasks belong to the default project). */
  private workspaceOf(initiativeId: string) {
    const s = this.store.state;
    return s.projects?.[s.initiatives[initiativeId]?.projectId ?? "default"]?.studioWorkspaceId ?? "default";
  }
  repositoryName(batch: IntegrationBatch) {
    const s = this.store.state;
    const id = batch.repositoryId ?? this.legacyRepository(batch) ?? batch.destinationRepositoryId ?? "";
    return s.repositories[id]?.name ?? "a repository";
  }

  /** Why a batch could not be prepared, in words a person can act on. */
  private whyNotReady(batch: IntegrationBatch, error?: unknown) {
    const where = this.repositoryName(batch);
    const failed = batch.steps.filter(step => !step.ok).at(-1);
    const line = (text: string) => text.split("\n").find(row => row.trim())?.trim().slice(0, 200) ?? "";
    if (error) return `${where}: ${line(error instanceof Error ? error.message : String(error))}`;
    if (batch.state === "conflict") return `${where}: its changes conflict with what is already in the repository`;
    if (failed?.step === "validate") return `${where}: the final check on the combined changes did not pass (${line(failed.detail)})`;
    if (failed) return `${where}: ${line(failed.detail)}`;
    return `${where}: the changes could not be prepared`;
  }

  private chainKey(batch: IntegrationBatch) {
    return `${batch.destinationRepositoryId ?? batch.repositoryId ?? ""}:${batch.destinationBranch ?? ""}`;
  }

  private forgetCandidate(batch: IntegrationBatch, state?: IntegrationBatch["state"]) {
    const candidate = batch.candidatePath;
    this.store.mutate(() => {
      batch.pendingDelivery = undefined; batch.validatedHead = undefined; batch.candidatePath = undefined; batch.acceptedHead = undefined;
      if (state) batch.state = state;
    });
    if (candidate) rmSync(candidate, { recursive: true, force: true });
  }

  /**
   * Deliver every batch of an initiative together: all of them are prepared and checked first, and only then published.
   * If anything fails, nothing is left delivered (what was published is undone) and the group says why.
   */
  async processGroup(initiativeId: string, batchIds: string[], strategy?: IntegrationStrategy): Promise<DeliveryGroup> {
    const group = this.group(initiativeId, batchIds, strategy);
    if (group.state === "published" || this.groupsBusy.has(group.id)) return group;
    this.groupsBusy.add(group.id);
    const s = this.store.state;
    const batches = () => group.batchIds.map(id => s.batches[id]);
    const use = strategy ?? group.strategy;
    try {
      if (group.rollingBack) return await this.rollbackGroup(group); // a restart interrupted the undo: finish it
      const resuming = group.state === "publishing";
      if (!resuming) {
        this.setGroup(group, { state: "preparing", detail: "Checking every repository before anything is delivered.", ...(use ? { strategy: use } : {}) });
        const list = batches();
        let failure: string | undefined;
        for (const [index, batch] of list.entries()) {
          if (batch.state === "published") continue; // delivered earlier and still in place (a retry after an incomplete undo)
          if (batch.state !== "validated") { // a fresh preparation changes the base later batches for the same place were built on
            for (const later of list.slice(index + 1)) if (later.state === "validated" && this.chainKey(later) === this.chainKey(batch)) this.forgetCandidate(later, "queued");
          }
          try { await this.process(batch.id, use, { holdBeforePublish: true }); }
          catch (error) { failure = this.whyNotReady(batch, error); break; }
          if (batch.state !== "validated") { failure = this.whyNotReady(batch); break; }
        }
        if (failure) {
          const prior = (group.published ?? []).filter(id => s.batches[id]?.state === "published");
          const kept = prior.length ? ` Still in place from an earlier attempt: ${prior.map(id => this.repositoryName(s.batches[id])).join(", ")}.` : "";
          this.setGroup(group, { state: prior.length ? "partial" : "failed", detail: `${failure}.${kept}` });
          this.ledger.emitEvent({ eventType: "delivery.group.failed", initiativeId, payload: { groupId: group.id, batchIds: group.batchIds, reason: group.detail } });
          return group;
        }
        const combined = await this.crossCheck(group);
        if (combined) {
          this.setGroup(group, { state: "failed", detail: `${combined}. Nothing was delivered.` });
          this.ledger.emitEvent({ eventType: "delivery.group.failed", initiativeId, payload: { groupId: group.id, batchIds: group.batchIds, reason: group.detail } });
          return group;
        }
      }
      const pending = batches().filter(batch => batch.state === "validated")
        .sort((a, b) => Number(a.pendingDelivery?.strategy === "pull-request") - Number(b.pendingDelivery?.strategy === "pull-request")); // pull requests last: least reversible
      this.setGroup(group, { state: "publishing", detail: `Delivering to ${group.batchIds.length} repositories together.`, published: group.published ?? [] });
      for (const batch of pending) {
        try {
          await this.process(batch.id, use);
          if (batch.state !== "published") throw new Error("the delivery did not finish");
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          const first = reason.split("\n").find(row => row.trim())?.trim().slice(0, 200) ?? "";
          return await this.rollbackGroup(group, `${this.repositoryName(batch)} could not be delivered: ${first}.`);
        }
        this.store.mutate(() => { if (!group.published!.includes(batch.id)) group.published!.push(batch.id); });
      }
      // pull requests open only now that every repository has its branch: nobody is notified of a delivery that then falls over
      for (const batch of group.batchIds.map(id => s.batches[id])) {
        const record = Object.values(s.deliveries).find(d => d.batchId === batch.id && d.outcome === "created");
        if (!record?.pullRequest || record.pullRequest.number || batch.state !== "published") continue;
        try { await this.openPullRequest(batch, record); }
        catch (error) {
          const first = (error instanceof Error ? error.message : String(error)).split("\n").find(row => row.trim())?.trim().slice(0, 200) ?? "";
          return await this.rollbackGroup(group, `${this.repositoryName(batch)} could not be delivered: ${first}.`);
        }
      }
      // packages go to the registry last of all: it is the one delivery that cannot be fully taken back
      for (const batch of group.batchIds.map(id => s.batches[id])) {
        const record = Object.values(s.deliveries).find(d => d.batchId === batch.id && d.outcome === "created");
        if (!record?.package || record.package.state === "published" || batch.state !== "published") continue;
        try { await this.publishPackage(batch, record, batch.candidatePath!); }
        catch (error) {
          const first = (error instanceof Error ? error.message : String(error)).split("\n").find(row => row.trim())?.trim().slice(0, 200) ?? "";
          return await this.rollbackGroup(group, `${record.package.name}@${record.package.version} could not be published to the registry: ${first}.`);
        }
      }
      this.setGroup(group, { state: "published", rollingBack: false, detail: `Delivered to ${group.batchIds.length} repositories together.` });
      this.ledger.emitEvent({ eventType: "delivery.group.published", initiativeId, payload: { groupId: group.id, batchIds: group.batchIds } });
      return group;
    } catch (error) {
      // anything unexpected before publication began delivered nothing
      if (group.state === "preparing") this.setGroup(group, { state: "failed", detail: `Delivery could not start: ${error instanceof Error ? error.message : error}. Nothing was delivered.` });
      throw error;
    } finally { this.groupsBusy.delete(group.id); }
  }

  /** Undo everything this group published (newest first). Anything that cannot be undone is named, never glossed over. */
  private async rollbackGroup(group: DeliveryGroup, reason?: string): Promise<DeliveryGroup> {
    const s = this.store.state;
    const why = reason ?? group.detail;
    this.setGroup(group, { rollingBack: true, detail: why });
    const published = [...(group.published ?? [])].reverse().map(id => s.batches[id]).filter(Boolean);
    // a batch whose own publication failed part-way may have left something behind too
    const interrupted = group.batchIds.map(id => s.batches[id]).filter(b => b.state === "validated" && b.pendingDelivery?.undo).reverse();
    const leftovers: string[] = [];
    const stillOut: string[] = [];
    for (const batch of [...interrupted, ...published]) {
      const wasPublished = batch.state === "published";
      const record = wasPublished ? Object.values(s.deliveries).find(d => d.batchId === batch.id && d.outcome === "created") : batch.pendingDelivery;
      if (!record) { leftovers.push(`${this.repositoryName(batch)}: no delivery record was found`); stillOut.push(batch.id); continue; }
      try {
        await this.undoPublication(batch, record, wasPublished);
        this.store.mutate(() => {
          if (!wasPublished) { record.undo = undefined; return; }
          record.outcome = "rolled-back"; record.detail = `${record.detail} (undone: the delivery to the other repositories did not complete)`;
          batch.steps.push({ step: "publish", ok: false, detail: "undone: the delivery to the other repositories did not complete", at: nowIso() });
        });
        if (wasPublished) {
          this.forgetCandidate(batch, "rolled-back");
          this.requeuePackages(batch, "delivery undone: the delivery to several repositories did not complete");
        }
      } catch (error) {
        if (wasPublished) stillOut.push(batch.id);
        leftovers.push(this.leftover(batch, record, error));
      }
    }
    this.store.mutate(() => { group.published = stillOut.reverse(); });
    const undone = published.length - stillOut.length;
    if (leftovers.length) {
      this.setGroup(group, { state: "partial", rollingBack: false,
        detail: `${why} Some of it could not be undone and needs cleaning up by hand: ${leftovers.join("; ")}.` });
    } else {
      this.setGroup(group, { state: "rolled-back", rollingBack: false,
        detail: `${why}${undone ? " What had already been delivered was undone." : ""}` });
    }
    this.ledger.emitEvent({ eventType: "delivery.group.rolled_back", initiativeId: group.initiativeId,
      payload: { groupId: group.id, batchIds: group.batchIds, state: group.state, reason: group.detail } });
    return group;
  }

  private leftover(batch: IntegrationBatch, record: DeliveryRecord, error: unknown) {
    const where = this.repositoryName(batch);
    const why = (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 200);
    if (record.package && record.package.state !== "unpublished" && /registry/.test(why)) return `${where}: ${why}`;
    if (record.pullRequest) return `${where}: the draft pull request${record.pullRequest.number ? ` #${record.pullRequest.number}` : ""} and its branch on GitHub may still exist (${why})`;
    if (record.strategy === "patch-bundle") return `${where}: the patch file${record.destinationPath ? ` ${record.destinationPath}` : ""} was not removed (${why})`;
    return `${where}: the branch ${record.ref?.split("@")[0] ?? ""} still has the delivered commit (${why})`;
  }

  private requeuePackages(batch: IntegrationBatch, note: string) {
    const s = this.store.state;
    this.store.mutate(() => {
      for (const id of batch.changeSetIds) {
        const execution = s.executions[s.changeSets[id]?.executionId];
        const item = execution && s.packageStates[packageKey(execution.planId, execution.workPackageId)];
        if (!item || (item.state !== "Integrated" && item.state !== "Delivered")) continue;
        this.advancePackage(execution.planId, execution.workPackageId, "IntegrationQueued", note);
        refreshInitiativeDelivery(s, execution.planId);
      }
    });
  }

  private async openPullRequest(batch: IntegrationBatch, record: DeliveryRecord) {
    const target = record.pullRequest!;
    const [branch, head] = record.ref!.split("@");
    const { created, ...request } = await this.pullRequests!.publish({ checkout: batch.candidatePath!, target, branch, head, expected: record.undo?.previousRef,
      title: this.store.state.initiatives[batch.initiativeId]?.title ?? "Dev Studio delivery" });
    this.store.mutate(() => {
      Object.assign(target, request); record.undo = { ...record.undo, createdPullRequest: created };
      batch.steps.push({ step: "deliver", ok: true, detail: request.url ?? `pull request #${request.number}`, at: nowIso() });
    });
    this.ledger.emitEvent({ eventType: "delivery.pr.created", initiativeId: batch.initiativeId, payload: { batchId: batch.id, head, pullRequest: target } });
  }

  /**
   * The registry token for a package and where it came from. The steps that publish it name the environment and runner they
   * ran on; they must agree on whose credential that is, or the delivery stops before anything is published.
   */
  private credentialFor(target: PublishTarget, scope: { environmentId?: string; runnerId?: string } | undefined) {
    return this.registryToken(target, scope ?? {});
  }

  /** What to publish for a batch, checked now so that nothing is delivered if the registry would refuse it. */
  private async preparePackage(wanted: { registry: string; tokenEnv?: string; tag?: string }[], checkout: string,
    placements: ({ runnerId: string; environmentId?: string } | undefined)[] = []): Promise<DeliveryRecord["package"]> {
    if (!wanted.length) return undefined;
    const target = wanted[0];
    if (wanted.some(other => other.registry !== target.registry || other.tokenEnv !== target.tokenEnv || other.tag !== target.tag)) throw new Error("steps in one repository name different registries");
    const scopes = placements.map(p => p && { ...(p.environmentId && { environmentId: p.environmentId }), runnerId: p.runnerId });
    const sources = scopes.map(scope => this.credentialFor(target, scope)?.source);
    if (new Set(sources.map(source => JSON.stringify(source ?? null))).size > 1) {
      throw new Error(`the steps that publish this package ran in places with different registry tokens (${sources.map(s => s ? sourceWords(s) : "none").join(", ")}); run them in one environment`);
    }
    const credentialScope = scopes[0];
    const credential = this.credentialFor(target, credentialScope);
    this.packages.ready(target, credential?.value);
    const identity = this.packages.identify(checkout);
    if (await this.packages.exists(target, identity, credential?.value)) throw new Error(`${identity.name}@${identity.version} is already published to ${target.registry}; raise the version in package.json`);
    return { ...identity, registry: target.registry, tokenEnv: target.tokenEnv, tag: target.tag, state: "ready", ...(credentialScope && { credentialScope }) };
  }

  private async publishPackage(batch: IntegrationBatch, record: DeliveryRecord, checkout: string) {
    const pkg = record.package;
    if (!pkg || pkg.state === "published") return;
    const target = { registry: pkg.registry, tokenEnv: pkg.tokenEnv, tag: pkg.tag };
    const credential = this.credentialFor(target, pkg.credentialScope);
    this.store.mutate(() => { pkg.state = "publishing"; }); // written down first: a crash now still lets the undo find it
    // a retry after a crash may find it already there (it was unused when checked)
    if (!(await this.packages.exists(target, pkg, credential?.value))) await this.packages.publish(checkout, target, pkg, credential?.value);
    this.store.mutate(() => {
      pkg.state = "published";
      record.detail = `${record.detail}; published ${pkg.name}@${pkg.version} to ${pkg.registry}`;
      batch.steps.push({ step: "publish", ok: true, detail: `package ${pkg.name}@${pkg.version} published to ${pkg.registry}${credential ? ` with ${sourceWords(credential.source)}` : ""}`, at: nowIso() });
    });
  }

  /** Take a package this delivery put on the registry back down. */
  private async takeDown(record: DeliveryRecord) {
    const pkg = record.package;
    if (!pkg || (pkg.state !== "publishing" && pkg.state !== "published")) return;
    const target = { registry: pkg.registry, tokenEnv: pkg.tokenEnv, tag: pkg.tag };
    const credential = this.credentialFor(target, pkg.credentialScope);
    if (await this.packages.exists(target, pkg, credential?.value)) await this.packages.unpublish(target, pkg, credential?.value);
    this.store.mutate(() => { pkg.state = "unpublished"; });
  }

  private async undoPublication(batch: IntegrationBatch, record: DeliveryRecord, published: boolean) {
    const problems: string[] = [];
    try { await this.takeDown(record); }
    catch (error) { problems.push(`the package ${record.package!.name}@${record.package!.version} may still be on the registry (${(error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 160)})`); }
    try { await this.undoGit(batch, record, published); }
    catch (error) { problems.push(error instanceof Error ? error.message : String(error)); }
    if (problems.length) throw new Error(problems.join("; "));
  }

  /** Reverse one publication. `published` is false for a batch whose own publication failed, where our push may never have landed. */
  private async undoGit(batch: IntegrationBatch, record: DeliveryRecord, published: boolean) {
    const s = this.store.state;
    const destination = s.repositories[batch.destinationRepositoryId ?? batch.repositoryId ?? ""];
    if (!destination) throw new Error("the delivery repository is no longer registered");
    if (record.strategy === "local-commit") {
      if (realpathSync(destination.path) !== destination.path) throw new Error("delivery repository path changed");
      const [branch, head] = record.ref!.split("@");
      const ref = `refs/heads/${branch}`;
      const previous = record.undo?.previousRef;
      const found = await git(destination.path, "rev-parse", "--verify", "--quiet", ref);
      const current = found.code === 0 ? found.stdout.trim() : undefined;
      if (current === previous) return; // already as it was before
      if (current !== head) {
        if (published) throw new Error("the branch changed after delivery, so it was left as it is");
        return; // our update never landed
      }
      // the expected old value makes git refuse if anything else moved the branch in the meantime
      if (previous) await checkedGit(destination.path, "update-ref", ref, previous, head);
      else await checkedGit(destination.path, "update-ref", "-d", ref, head);
    } else if (record.strategy === "patch-bundle") {
      const path = record.destinationPath ?? (batch.destinationRepositoryId ? join(destination.path, `${batch.id.toLowerCase()}.patch`) : undefined);
      if (!path || !record.undo?.createdFile) return; // artifact-only bundles and files that were already there need no undo
      const present = lstatSync(path, { throwIfNoEntry: false });
      if (!present) return;
      const patch = record.artifact && this.artifacts.get(record.artifact.uri);
      if (!present.isFile() || !patch || !readFileSync(path).equals(patch)) throw new Error("the file was changed after delivery, so it was left in place");
      rmSync(path);
    } else if (record.strategy === "pull-request") {
      const pr = record.pullRequest;
      if (!pr) return;
      if (!this.pullRequests?.rollback) throw new Error("the pull-request publisher cannot undo a delivery");
      const [branch, head] = record.ref!.split("@");
      // wave1-B5: the routing fields say which binding (App) or the legacy token undoes it; never a credential
      await this.pullRequests.rollback({ target: { owner: pr.owner, repository: pr.repository, base: pr.base,
        ...(pr.via && { via: pr.via }), ...(pr.bindingId && { bindingId: pr.bindingId, githubRepositoryId: pr.githubRepositoryId }) }, branch, head, number: pr.number,
        previous: record.undo?.previousRef, created: record.undo?.createdPullRequest });
    }
  }

  /**
   * Startup recovery. A group that was publishing when the controller stopped is finished (publication is idempotent) or its undo is
   * finished; a group that was still preparing delivered nothing and is simply marked as not delivered.
   */
  async resumeGroups(): Promise<string[]> {
    const s = this.store.state;
    const notes: string[] = [];
    for (const group of Object.values(s.deliveryGroups)) {
      if (group.state === "preparing") {
        const kept = (group.published ?? []).filter(id => s.batches[id]?.state === "published").map(id => this.repositoryName(s.batches[id]));
        this.setGroup(group, kept.length
          ? { state: "partial", detail: `The controller restarted while delivery was being retried. Still in place from an earlier attempt: ${kept.join(", ")}. Try delivering again to finish.` }
          : { state: "failed", detail: "The controller restarted while the changes were being checked. Try delivering again." });
        notes.push(`${group.id}: interrupted while preparing`);
      } else if (group.state === "publishing") {
        notes.push(`${group.id}: resumed ${group.rollingBack ? "undo" : "delivery"}`);
        await this.processGroup(group.initiativeId, group.batchIds, group.strategy).catch(error => {
          this.setGroup(group, { state: "partial", rollingBack: false, detail: `Delivery could not be resumed after a restart: ${error instanceof Error ? error.message : error}` });
        });
      }
    }
    return notes;
  }

  private advancePackage(planId: string, id: string, state: WorkPackageState, note: string) {
    const item = this.store.state.packageStates[packageKey(planId, id)];
    item.state = state;
    item.history.push({ at: nowIso(), to: state, note });
  }

  private legacyRepository(batch: IntegrationBatch) {
    const s = this.store.state;
    const change = s.changeSets[batch.changeSetIds[0]];
    if (change?.repositoryId) return change.repositoryId;
    const execution = s.executions[change?.executionId];
    return s.plans[execution?.planId]?.packages.find(w => w.metadata.id === execution.workPackageId)?.spec.repositories[0]?.id;
  }

  private async prepareDelivery(batch: IntegrationBatch, path: string, head: string, base: string, strategy: IntegrationStrategy,
      branch: string, target?: PullRequestTarget): Promise<DeliveryRecord> {
    const record: DeliveryRecord = { id: newId("DEL"), batchId: batch.id, strategy, outcome: "created", detail: "", idempotencyKey: `delivery:${batch.id}:${strategy}`, createdAt: nowIso() };
    if (strategy === "patch-bundle") {
      const patch = await git(path, "format-patch", "--stdout", `${base}..${head}`);
      if (patch.code) throw new Error(patch.stderr);
      record.artifact = this.artifacts.put(patch.stdout, "text/x-patch");
      record.detail = "verified patch series";
    } else {
      record.ref = `${branch}@${head}`;
      record.pullRequest = target;
      record.detail = target ? "verified GitHub draft pull request" : "verified local branch";
    }
    return record;
  }

  private publishPatch(destination: Repository, batch: IntegrationBatch, delivery: DeliveryRecord) {
    if (realpathSync(destination.path) !== destination.path) throw new Error("delivery folder changed");
    const patch = delivery.artifact && this.artifacts.get(delivery.artifact.uri);
    if (!patch) throw new Error("verified patch is unavailable");
    const output = join(destination.path, `${batch.id.toLowerCase()}.patch`);
    const staging = mkdtempSync(join(destination.path, ".devstudio-delivery-"));
    try {
      const temporary = join(staging, "patch");
      writeFileSync(temporary, patch, { mode: 0o600 });
      try { linkSync(temporary, output); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existing = lstatSync(output);
        if (!existing.isFile() || existing.size !== patch.length) throw error;
        const fd = openSync(output, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try { if (!readFileSync(fd).equals(patch)) throw error; }
        finally { closeSync(fd); }
      }
      return output;
    } finally { rmSync(staging, { force: true, recursive: true }); }
  }

  private async publish(repo: Repository, path: string, delivery: DeliveryRecord, head: string, expected?: string) {
    if (realpathSync(repo.path) !== repo.path) throw new Error("delivery repository path changed");
    const [branch, approvedHead] = delivery.ref!.split("@");
    if (head !== approvedHead) throw new Error("validated head changed before publication");
    const ref = `refs/heads/${branch}`;
    const current = await git(repo.path, "rev-parse", "--verify", ref);
    if (current.code === 0 && current.stdout.trim() === head) return; // previous publication completed before controller restart
    if (expected) await checkedGit(path, "merge-base", "--is-ancestor", expected, head);
    await checkedGit(path, "push", "--quiet", `--force-with-lease=${ref}:${expected ?? ""}`, repo.path, `${head}:${ref}`);
  }
}
