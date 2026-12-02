import { constants, linkSync, lstatSync, mkdtempSync, openSync, closeSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { IntegrationBatch, DeliveryRecord, ExecutionEvidence, Repository, WorkPackageState } from "../contracts/index.ts";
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

export type IntegrationStrategy = Exclude<DeliveryRecord["strategy"], "findings-report">;

export class IntegrationEngine {
  private busy = new Set<string>();
  constructor(private store: OperationalStore, private ledger: EventLedger, private artifacts: ArtifactStore, private verify: VerifyTree, private pullRequests?: PullRequestPublisher) {}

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
    const execution = s.executions[change?.executionId];
    const plan = s.plans[execution?.planId];
    const wp = plan?.packages.find(w => w.metadata.id === change?.workPackageId);
    if (!wp || !plan.approved || !change.commit || !execution.workspaceId || execution.initiativeId !== initiativeId ||
        execution.state !== "Succeeded" || !execution.evidenceRef || execution.changeSetId !== id ||
        s.packageStates[packageKey(plan.id, wp.metadata.id)]?.state !== "IntegrationQueued") {
      throw new Error("missing queued, verified change set");
    }
    if (plan.approvedDigest && approvedPlanDigest(plan) !== plan.approvedDigest) throw new Error("approved plan content changed");
    const repo = s.repositories[wp.spec.repositories[0].id];
    if (repo.readOnly || wp.spec.output === "report") throw new Error("report-only work cannot be integrated");
    const environment = s.environments[execution.environmentId ?? ""];
    const evidence = this.artifacts.getJson<ExecutionEvidence>(execution.evidenceRef);
    if (!evidence?.acceptanceValidation.passed || !evidence.scopeValidation.passed || evidence.executionId !== execution.executionId ||
        evidence.resultCommit !== change.commit || evidence.sourceBaseline !== change.baseline ||
        evidence.environmentDigest !== environment?.compiled?.lock?.environmentDigest ||
        environment?.runtimeImageId && evidence.imageDigest !== environment.runtimeImageId ||
        digestOf(evidence.serviceImageDigests ?? {}) !== digestOf(environment?.runtimeServiceImages ?? {})) throw new Error("change set does not match verified evidence");
    return { change, execution, wp, repo, environment: environment!, workspace: join(dirname(this.store.path), "workspaces", execution.workspaceId) };
  }

  async process(batchId: string, strategyOverride?: IntegrationStrategy) {
    const s = this.store.state;
    const batch = s.batches[batchId];
    if (!batch) throw new Error("unknown batch");
    if (batch.state === "published") return batch;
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
    if (Object.values(s.batches).some(b => b.id !== batch.id && b.initiativeId === batch.initiativeId &&
        b.state === "validated" && (pinned && strategy === "local-commit"
          ? b.destinationRepositoryId === destination.id && b.destinationBranch === branch : b.repositoryId === repo.id))) {
      throw new Error("another validated batch must finish publication first");
    }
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
      const previousBatch = s.batches[previous?.batchId ?? ""];
      const expectedLocal = delivered.filter(d => d.strategy === "local-commit").at(-1)?.ref?.split("@")[1] ?? pinned?.expectedHead;
      let delivery = batch.pendingDelivery;
      if (delivery && delivery.strategy !== strategy) throw new Error("validated batch must publish with its original strategy");
      if (!delivery) {
        const legacyRef = previous?.ref?.split("@")[1];
        const base = previousBatch?.acceptedHead ?? legacyRef ?? pinned?.baseHead ?? items[0].change.baseline;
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
        const scope = { writable: items.flatMap(i => i.wp.spec.scope.writable), protected: [] };
        const first = items[0].wp;
        const review = validateScope({ ...first, spec: { ...first.spec, scope } }, paths);
        const protectedPath = paths.find(path => !items.some(i => matchesAny(path, i.wp.spec.scope.writable) &&
          !matchesAny(path, i.wp.spec.scope.protected)));
        step("review", review.passed && !protectedPath, protectedPath ? `protected path: ${protectedPath}` : "combined path scope");
        if (!review.passed || protectedPath) throw new Error("combined tree failed scope review");
        for (const { wp, environment, execution, change } of items) {
          const commands = wp.spec.verifyCommand ? [wp.spec.verifyCommand] : [];
          const workflows = wp.spec.acceptance.flatMap(id => changeVerifiers.has(id) ? [{ id, verify: changeVerifiers.get(id)! }] : []);
          if (!commands.length && !workflows.length) throw new Error(`missing aggregate check for ${wp.metadata.id}`);
          for (const command of commands) {
            const check = await this.verify(scratch, head, environment, command);
            const evidence = this.artifacts.putJson({ batchId, head, executionId: execution.executionId, command,
              environmentDigest: environment.compiled.lock!.environmentDigest, ...check });
            step("validate", check.code === 0, `${wp.metadata.id}: exit ${check.code} (${evidence.uri})`);
            if (check.code) { this.store.mutate(() => { batch.state = "failed"; }); return batch; }
          }
          for (const workflow of workflows) {
            const check = await workflow.verify(wp, {
              source: scratch, baseline: change.baseline, candidate: head, artifacts: this.artifacts,
              run: (commit, command, overlay) => this.verify(scratch!, commit, environment, command, overlay),
            });
            step("validate", check.passed, `${wp.metadata.id} ${workflow.id}: ${check.detail}${check.evidence ? ` (${check.evidence.uri})` : ""}`);
            if (!check.passed) { this.store.mutate(() => { batch.state = "failed"; }); return batch; }
          }
        }
        const target = strategy === "pull-request" ? await this.pullRequests!.target(repo.path) : undefined;
        delivery = await this.prepareDelivery(batch, scratch, head, base, strategy, branch, target);
        this.store.mutate(() => {
          batch.state = "validated";
          batch.pendingDelivery = delivery;
          batch.validatedHead = head;
          batch.candidatePath = scratch;
        });
        scratch = undefined; // publication may be retried using this exact validated tree
      }
      const candidate = batch.candidatePath!;
      const head = await checkedGit(candidate, "rev-parse", "HEAD");
      if (head !== batch.validatedHead) throw new Error("validated head changed before publication");
      if (delivery.strategy === "local-commit") await this.publish(destination, candidate, delivery, head, expectedLocal);
      if (pinned && delivery.strategy === "patch-bundle") {
        const destinationPath = this.publishPatch(destination, batch, delivery);
        this.store.mutate(() => { delivery!.destinationPath = destinationPath; });
      }
      if (delivery.strategy === "pull-request") {
        const target = delivery.pullRequest!;
        const [branch] = delivery.ref!.split("@");
        const prior = delivered.filter(d => d.strategy === "pull-request" &&
          d.pullRequest?.owner === target.owner && d.pullRequest?.repository === target.repository).at(-1);
        const request = await this.pullRequests!.publish({ checkout: candidate, target, branch, head,
          expected: prior?.ref?.split("@")[1], title: s.initiatives[batch.initiativeId]?.title ?? "Dev Studio delivery" });
        this.store.mutate(() => { Object.assign(target, request); });
      }
      step("publish", true, delivery.detail);
      step("deliver", true, delivery.pullRequest?.url ?? delivery.ref ?? delivery.artifact!.uri);
      this.store.mutate(() => {
        batch.acceptedHead = head;
        batch.state = "published";
        batch.pendingDelivery = undefined;
        s.deliveries[delivery.id] = delivery;
        for (const { execution, wp } of items) {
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

  private advancePackage(planId: string, id: string, state: WorkPackageState, note: string) {
    const item = this.store.state.packageStates[packageKey(planId, id)];
    item.state = state;
    item.history.push({ at: nowIso(), to: state, note });
  }

  private legacyRepository(batch: IntegrationBatch) {
    const s = this.store.state;
    const execution = s.executions[s.changeSets[batch.changeSetIds[0]]?.executionId];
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
