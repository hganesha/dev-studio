import { realpathSync } from "node:fs";
import { join } from "node:path";
import { AcpSkillCommands } from "./acp-commands.ts";
import type { HarnessId, HarnessIntegrationId, SkillBundle, SkillEvidence, SkillLockEntry, VerificationResult, WorkPackage } from "../contracts/index.ts";
import { shortDigest } from "../common/canonical.ts";
import { canonicalCriterion } from "../verification-engine/verify.ts";
import { bundleOf, BUNDLES_DIR, snapshotFor, type BundleSnapshot, type SnapshotStore } from "./bundles.ts";
import { loadObservation, sameDiscoveryRoot, SKILL_DISCOVERY, supportsCodexBindings } from "./discovery.ts";
import { DEFAULT_BINDING_POLICY, downgradeAfterStaging, resolveSkill } from "./lock.ts";
import { SkillLoadObserver } from "./observe.ts";
import { stagedIntact, stageSnapshot, StagingError } from "./stage.ts";

/** True when a package locks at least one skill with a bundle; only those attempts do any skill work. */
export const hasBundledSkills = (wp: WorkPackage) => (wp.spec.skillLock ?? []).some(entry => !!entry.bundleDigest);

interface Item { entry: SkillLockEntry; snapshot?: BundleSnapshot; bundle?: SkillBundle; problem?: string; evidence: SkillEvidence }

/**
 * One attempt's bundled skills, from resolution to verification (B3.3–B3.5). The engine drives it: resolve before launch
 * (again once the runner is known), stage into the checkout, add the skills note to the brief, watch harness events, then
 * record the verifier outcome. Locks without a bundle digest are left alone, so plans approved before bundles run exactly
 * as they did.
 */
export class SkillAttempt {
  private constructor(private items: Item[], readonly harness: HarnessId, private integration: HarnessIntegrationId, private readOnlyReview: boolean) {}

  /** wave2-B4: the harness version discovery reported, for integrations whose skill discovery starts at a version */
  harnessVersion?: string;

  /** Undefined when the package locks no bundled skill. */
  static for(wp: WorkPackage, harness: HarnessId, integrationId: HarnessIntegrationId, store?: SnapshotStore, root = BUNDLES_DIR): SkillAttempt | undefined {
    const bundled = (wp.spec.skillLock ?? []).filter(entry => entry.bundleDigest);
    if (!bundled.length) return undefined;
    return new SkillAttempt(bundled.map(entry => {
      const { snapshot, problem } = snapshotFor(entry.bundleDigest!, entry.bundle, store, root);
      const bundle = snapshot ? bundleOf(snapshot) : undefined;
      const policy = entry.bindingPolicy ?? DEFAULT_BINDING_POLICY;
      const observable = loadObservation(integrationId) === "tool-event";
      const evidence: SkillEvidence = {
        skillId: entry.id, version: entry.version, digest: entry.digest, bundleDigest: entry.bundleDigest!, bindingPolicy: policy, integrationId,
        resolution: { route: "task-brief", candidates: [] },
        staged: { state: "not-staged", detail: "not staged yet" },
        advertised: { state: "not-observable", detail: observable
          ? `not observable on this integration (${integrationId}): the normalized session event does not carry the skill list`
          : `not observable on this integration (${integrationId})` },
        invocation: { requested: false, observed: "not-observable", detail: "not launched yet" },
        verified: { state: "not-run", detail: "the attempt has not been verified" },
      };
      return { entry, snapshot, bundle, problem, evidence };
    }), harness, integrationId, wp.spec.output === "report" && wp.spec.workflow === "review");
  }

  get integrationId(): HarnessIntegrationId { return this.integration; }

  /**
   * Moves the attempt to the integration the runner actually negotiated (chunk A's launch descriptor). A staged copy still
   * serves an integration with the same discovery root, so only the recorded ID changes. Otherwise the staged files are not
   * discovered by what will run: a `native-required` skill is blocked before the harness starts, and one that allows the brief
   * falls back to the approved procedure the brief already carries, with the reason recorded.
   */
  retarget(actual: HarnessIntegrationId): string[] {
    if (actual === this.integration) return [];
    const from = this.integration, keep = sameDiscoveryRoot(from, actual);
    this.integration = actual;
    for (const item of this.items) {
      item.evidence.integrationId = actual;
      const r = item.evidence.resolution;
      if (r.route !== "native" || keep && r.binding?.kind !== "native-workflow") continue;
      const why = `the runner negotiated ${actual}, which does not discover skills staged for ${from}`;
      item.evidence.resolution = item.evidence.bindingPolicy === "native-required"
        ? { route: "blocked", candidates: r.candidates, blockedReason: `${item.entry.id}: resolved for ${from}, but ${why}` }
        : downgradeAfterStaging(r, item.evidence.bindingPolicy, item.entry.id, this.harness, actual, why);
      if (item.evidence.resolution.route === "task-brief") item.evidence.resolution.fallbackReason = why;
      this.requestFact(item);
    }
    return this.blocked();
  }

  /** Resolves every skill; returns the reasons of any that are blocked. Call before provisioning, and again once placed. */
  resolve(runner?: { runnerId: string; remote: boolean; runtime: string }): string[] {
    for (const item of this.items) {
      item.evidence.resolution = resolveSkill({ entry: item.entry, bundle: item.bundle, bundleProblem: item.problem, harness: this.harness, integrationId: this.integrationId, runner,
        harnessVersion: this.harnessVersion, readOnlyReview: this.readOnlyReview });
      this.requestFact(item);
    }
    return this.blocked();
  }

  private requestFact(item: Item) {
    const r = item.evidence.resolution;
    item.evidence.invocation = r.route === "native"
      ? r.binding?.kind === "native-workflow"
        ? { requested: false, observed: "not-observed", detail: "awaiting review/start" }
        : { requested: true, requestedVia: `task brief names the staged skill; ${this.integrationId} discovers ${r.binding!.stagedPath}`, observed: "not-observable", detail: "not launched yet" }
      : r.route === "task-brief"
        ? { requested: true, requestedVia: "approved procedure in the task brief", observed: "not-observable",
          detail: "task-brief route: the procedure is text in the brief, so there is no load to observe" }
        : { requested: false, observed: "not-observable", detail: `blocked before launch: ${r.blockedReason}` };
  }

  blocked(): string[] { return this.items.flatMap(i => i.evidence.resolution.route === "blocked" ? [i.evidence.resolution.blockedReason!] : []); }

  /**
   * Stages every natively resolved skill into the checkout at `root`. A staging failure moves the skill to the brief when
   * its policy allows that, and blocks it otherwise. Returns the staged checkout-relative paths and any blocked reasons.
   */
  stage(root: string, runtime: string): { staged: string[]; blocked: string[] } {
    const staged: string[] = [];
    for (const item of this.items) {
      const r = item.evidence.resolution;
      if (r.route !== "native") {
        item.evidence.staged = { state: "not-staged", detail: r.route === "blocked" ? "blocked before staging" : "task-brief route: nothing to stage" };
        continue;
      }
      if (r.binding?.kind === "native-workflow") {
        item.evidence.staged = { state: "not-staged", detail: "review/start is an App Server method and needs no staged skill file" };
        continue;
      }
      try {
        const copy = stageSnapshot(root, r.binding!.stagedPath!, item.snapshot!, item.entry.bundleDigest!);
        staged.push(copy.path);
        item.evidence.staged = { state: "staged", path: copy.path, digest: copy.digest, readOnly: copy.readOnly,
          detail: `materialized from the artifact store by digest (${copy.files.length} file${copy.files.length === 1 ? "" : "s"}); ` +
            (copy.readOnly ? runtime === "docker" ? "read-only file modes, which a root process in the container can override" : "files 0444, directories 0555" : "the runtime did not allow read-only modes") };
      } catch (e) {
        const why = e instanceof StagingError ? e.message : `${(e as Error)?.message ?? e}`;
        item.evidence.resolution = downgradeAfterStaging(r, item.evidence.bindingPolicy, item.entry.id, this.harness, this.integrationId, why);
        item.evidence.staged = { state: "not-staged", detail: `staging failed: ${why}` };
        this.requestFact(item);
      }
    }
    return { staged, blocked: this.blocked() };
  }

  /** Controller-side App Server evidence. Apply only facts about an approved, resolved binding. */
  recordCodexSkill(skillId: string, facts: Partial<Pick<SkillEvidence, "advertised" | "invocation">>, unavailable?: string) {
    const item = this.items.find(i => i.entry.id === skillId);
    if (!item || this.integration !== "codex.app-server" || item.evidence.resolution.route !== "native") return;
    if (unavailable) {
      item.evidence.resolution = downgradeAfterStaging(item.evidence.resolution, item.evidence.bindingPolicy, skillId, this.harness, this.integration, unavailable);
      this.requestFact(item);
    }
    Object.assign(item.evidence, facts);
  }

  fallbackFromCodexReview(skillId: string) {
    const item = this.items.find(i => i.entry.id === skillId)!;
    const why = "Codex review/start cannot accept live steering or ask questions. Continuing the read-only review on the parent thread.";
    const candidates = item.evidence.resolution.candidates.map(c => c.outcome === "chosen"
      ? { ...c, outcome: "downgraded" as const, reason: why } : c);
    item.evidence.resolution = { route: "task-brief", fallbackReason: why, candidates,
      binding: { harness: "codex", integrationId: "codex.app-server", kind: "task-brief", invocation: "brief" } };
    this.requestFact(item);
  }

  stagedSkillIntact(skillId: string, root: string) {
    const item = this.items.find(i => i.entry.id === skillId);
    const path = item?.evidence.staged.path;
    if (!item?.snapshot || !path) return false;
    try {
      return realpathSync(join(root, path)) === join(realpathSync(root), path) && stagedIntact(root, path, item.snapshot);
    } catch { return false; }
  }

  acpCommands(root: string, persist: () => void) {
    return new AcpSkillCommands(this.items.map(({ evidence, bundle }) => ({
      evidence, harness: this.harness, name: evidence.resolution.binding?.nativeName ?? bundle?.id ?? evidence.skillId,
      intact: () => this.stagedSkillIntact(evidence.skillId, root),
    })), persist);
  }

  /** Text appended to the task brief for bundled skills. Empty when there are none, so other briefs are unchanged. */
  note(): string {
    const lines = this.items.flatMap(({ entry, evidence: { resolution: r, staged } }) => {
      const label = `${entry.id}@${entry.version}`;
      if (r.route === "native" && staged.state === "staged") {
        if (this.integrationId === "codex.app-server" && supportsCodexBindings(this.harnessVersion))
          return [`- ${label}: follow the approved procedure above. Use the read-only staged skill only if Studio sends it as a typed skill input.`];
        if (this.integrationId.endsWith(".acp"))
          return [`- ${label}: follow the approved procedure above. Use the staged skill only if Studio requests it with a leading command.`];
        return [`- ${label} is staged as a skill at ${staged.path}/SKILL.md (bundle ${shortDigest(entry.bundleDigest!)}). Load it with your skill tool before you start and follow it with the approved procedure above. The staged files are read-only and are not part of your change: do not edit, move or delete them.`];
      }
      if (r.route === "task-brief") {
        return [`- ${label}: ${r.fallbackReason ? `no native skill binding is available here (fallback: ${r.fallbackReason})` : "this agent uses it as text"}. Follow its approved procedure above; nothing is staged for it.`];
      }
      return [];
    });
    return lines.length ? `\n## Skills\n${lines.join("\n")}\n` : "";
  }

  /** Observer for the attempt's harness events. `roots` are the checkout as the harness sees it (host path, and /workspace in Docker). */
  observer(roots: string[]): SkillLoadObserver {
    return new SkillLoadObserver(this.integrationId, roots, this.items.flatMap(i => i.evidence.resolution.route === "native" && i.evidence.staged.state === "staged"
      ? [{ skillId: i.entry.id, name: i.evidence.resolution.binding!.nativeName ?? i.bundle!.id, rel: i.evidence.staged.path! }] : []));
  }

  /** After the session: whether each staged copy is intact, what the observer saw. */
  afterRun(root: string, observer?: SkillLoadObserver) {
    for (const item of this.items) {
      const ev = item.evidence;
      if (ev.staged.state === "staged") ev.staged = { ...ev.staged, intactAfterRun: stagedIntact(root, ev.staged.path!, item.snapshot!) };
      if (ev.resolution.route !== "native" || ev.staged.state !== "staged") continue;
      if (this.integration === "codex.app-server" && ev.advertised.state === "advertised") continue;
      if (this.integrationId.endsWith(".acp")) continue; // the root command gate records correlated reads
      const seen = observer?.result(item.entry.id) ?? { observed: "not-observable" as const, detail: `not observable on this integration (${this.integrationId})` };
      ev.invocation = { ...ev.invocation, observed: seen.observed, ...(seen.proof && { proof: seen.proof }), detail: seen.detail };
      if (!SKILL_DISCOVERY[this.integrationId]) ev.invocation.detail = `not observable on this integration (${this.integrationId})`;
    }
  }

  /** The verifier outcome for each skill: its own verifier's check when the skill names one, else the step's acceptance. */
  verify(result: VerificationResult | undefined) {
    for (const item of this.items) {
      const ev = item.evidence;
      if (!result) { ev.verified = { state: "not-run", detail: "the attempt ended before verification" }; continue; }
      const name = item.entry.verifier ? canonicalCriterion(item.entry.verifier) : undefined;
      const check = name ? result.checks.find(c => canonicalCriterion(c.name) === name) : undefined;
      ev.verified = check
        ? { state: check.passed ? "passed" : "failed", verifier: name, detail: check.detail ?? "" }
        : { state: result.passed ? "passed" : "failed", ...(name && { verifier: name }),
          detail: `${name ? `${name} did not report a separate check; ` : "no skill-specific verifier; "}the step's acceptance checks ${result.passed ? "passed" : "failed"}` };
    }
  }

  evidence(): SkillEvidence[] { return this.items.map(i => structuredClone(i.evidence)); }
}
