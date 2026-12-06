import { digestOf } from "../common/canonical.ts";
import type { HarnessId, WorkPackage, SkillBinding, SkillBindingCandidate, SkillBindingPolicy, SkillBundle, SkillEvidence, SkillLockEntry, SkillSpec, HarnessIntegrationId } from "../contracts/index.ts";
import { BundleError, loadBundle, snapshotFor, type LoadedBundle, type SnapshotStore } from "./bundles.ts";
import { CODEX_BINDING_VERSION, discoveryPath, discoveryVersionGap, supportsCodexBindings } from "./discovery.ts";

export const BINDING_POLICIES: SkillBindingPolicy[] = ["native-required", "brief-fallback-allowed"];
export const DEFAULT_BINDING_POLICY: SkillBindingPolicy = "brief-fallback-allowed";

/** The canonical skill a lock entry approved, without the fields that sit outside its digest. */
export function lockedSkill(entry: SkillLockEntry): SkillSpec {
  const { digest: _digest, bundleDigest: _bundle, bindingPolicy: _policy, ...skill } = entry;
  return skill;
}

/** True when the entry's `digest` still matches its skill. `bundleDigest` and `bindingPolicy` are covered by the approved plan digest instead. */
export const lockDigestHolds = (entry: SkillLockEntry) => digestOf(lockedSkill(entry)) === entry.digest;

/**
 * The lock entry for a skill. A skill without a bundle gets exactly the entry plans have always had ({ ...skill, digest }),
 * so its plan digest and brief do not change. A skill with a bundle also pins the bundle digest and the default policy.
 */
export function lockEntry(skill: SkillSpec, load: (id: string) => LoadedBundle = id => loadBundle(id)): SkillLockEntry {
  const entry: SkillLockEntry = { ...skill, digest: digestOf(skill) };
  if (!skill.bundle) return entry;
  let loaded: LoadedBundle;
  try { loaded = load(skill.bundle); }
  catch (e) { throw new Error(`skill ${skill.id}: ${e instanceof BundleError ? e.message : (e as Error)?.message ?? e}`); }
  if (loaded.bundle.skillId !== skill.id) throw new Error(`skill ${skill.id}: bundle ${skill.bundle} belongs to ${loaded.bundle.skillId}`);
  return { ...entry, bundleDigest: loaded.bundle.bundleDigest, bindingPolicy: loaded.bundle.bindingPolicy };
}

export interface ResolveInput {
  entry: SkillLockEntry;
  /** the approved bundle, or undefined with `bundleProblem` saying why it is not available */
  bundle?: SkillBundle;
  bundleProblem?: string;
  harness: HarnessId;
  integrationId: HarnessIntegrationId;
  /** known once the attempt is placed; before that the runner check is skipped */
  runner?: { runnerId: string; remote: boolean; runtime: string };
  /** wave2-B4: the harness version discovery reported; integrations with a minimum version need it */
  harnessVersion?: string;
  readOnlyReview?: boolean;
}

/**
 * Resolve before launch (B3.3): intersect the approved bindings with the attempt's harness, integration and runner, and
 * record why each candidate was chosen, unavailable or downgraded. A native-required skill with no eligible native binding
 * is blocked; an allowed fallback runs from the task brief and records why.
 */
export function resolveSkill(i: ResolveInput): SkillEvidence["resolution"] {
  const policy = i.entry.bindingPolicy ?? DEFAULT_BINDING_POLICY;
  const brief: SkillBinding = { harness: i.harness, integrationId: i.integrationId, kind: "task-brief", invocation: "brief" };
  if (!i.bundle) {
    const why = i.bundleProblem ?? "the approved bundle is not available";
    return policy === "native-required"
      ? { route: "blocked", candidates: [], blockedReason: `${i.entry.id} requires a native binding, but ${why}` }
      : { route: "task-brief", binding: brief, candidates: [], fallbackReason: why };
  }
  const candidates: SkillBindingCandidate[] = [];
  let native: SkillBinding | undefined, approvedBrief: SkillBinding | undefined;
  for (const b of i.bundle.bindings) {
    const add = (outcome: SkillBindingCandidate["outcome"], reason: string) => candidates.push({ binding: b, outcome, reason });
    if (b.harness !== i.harness) { add("unavailable", `for ${b.harness}; this attempt runs ${i.harness}`); continue; }
    if (b.integrationId !== i.integrationId) { add("unavailable", `needs ${b.integrationId}; this attempt uses ${i.integrationId}`); continue; }
    if (b.kind === "native-workflow") {
      if (b.integrationId !== "codex.app-server" || i.entry.id !== "review.code" || b.invocation !== "rpc" || !i.readOnlyReview) {
        add("unavailable", "review/start requires a read-only review.code work package on Codex App Server");
      } else if (!supportsCodexBindings(i.harnessVersion)) {
        add("unavailable", `review/start requires Codex ${CODEX_BINDING_VERSION} or newer`);
      } else if (i.bundle.proposedBehaviour.length || native) {
        add("unavailable", "another native binding was selected or bundle behaviour has not been approved");
      } else {
        native = b;
        add("chosen", "approved review.code binding to Codex review/start");
      }
      continue;
    }
    if (b.kind === "task-brief") {
      if (approvedBrief || native) add("unavailable", "not needed: another binding was chosen");
      else approvedBrief = b;
      continue;
    }
    const path = b.stagedPath ?? discoveryPath(b.integrationId, b.nativeName ?? i.bundle.id);
    if (!path) { add("unavailable", `${b.integrationId} has no certified skill discovery path`); continue; }
    const gap = discoveryVersionGap(b.integrationId, i.harnessVersion); // wave2-B4
    if (gap) { add("downgraded", gap); continue; }
    if (i.bundle.proposedBehaviour.length) {
      add("downgraded", `SKILL.md proposes ${i.bundle.proposedBehaviour.map(p => p.field).join(", ")}, which execution policy has not accepted`); continue;
    }
    if (i.runner?.remote) { add("downgraded", `runner ${i.runner.runnerId} is remote; a staged skill cannot travel on today's job transport`); continue; }
    if (native) { add("unavailable", "not needed: another native binding was chosen"); continue; }
    native = { ...b, stagedPath: path };
    candidates.push({ binding: native, outcome: "chosen", reason: `skill file staged at ${path} for ${b.integrationId}` });
  }
  if (approvedBrief && native) candidates.push({ binding: approvedBrief, outcome: "unavailable", reason: "not needed: a native binding was chosen" });
  if (native) return { route: "native", binding: native, candidates };
  const reasons = candidates.filter(c => c.binding.kind !== "task-brief").map(c => `${c.binding.integrationId} ${c.binding.kind}: ${c.reason}`);
  const why = reasons.length ? reasons.join("; ") : `the bundle has no native binding for ${i.integrationId}`;
  if (policy === "native-required") {
    return { route: "blocked", candidates, blockedReason: `${i.entry.id} requires a native binding on ${i.integrationId}: ${why}` };
  }
  if (approvedBrief) {
    candidates.push({ binding: approvedBrief, outcome: "chosen", reason: `approved task-brief binding for ${i.integrationId}` });
    return { route: "task-brief", binding: approvedBrief, candidates };
  }
  return { route: "task-brief", binding: brief, candidates, fallbackReason: why };
}

/** Moves a chosen native route to the task brief after staging failed, or blocks it when the policy requires native. */
export function downgradeAfterStaging(resolution: SkillEvidence["resolution"], policy: SkillBindingPolicy, skillId: string, harness: HarnessId, integrationId: HarnessIntegrationId, why: string): SkillEvidence["resolution"] {
  const candidates = resolution.candidates.map(c => c.outcome === "chosen" ? { ...c, outcome: "downgraded" as const, reason: `staging failed: ${why}` } : c);
  if (policy === "native-required") return { route: "blocked", candidates, blockedReason: `${skillId} requires a native binding, but staging failed: ${why}` };
  return { route: "task-brief", binding: { harness, integrationId, kind: "task-brief", invocation: "brief" }, candidates, fallbackReason: `staging failed: ${why}` };
}

/**
 * Keeps the snapshot of every bundle a plan locks in the artifact store, so the approved content can be staged later even if
 * the registry changes. Returns a problem for each bundle whose approved digest is no longer available.
 */
export function keepLockedBundles(packages: WorkPackage[], store: SnapshotStore, root?: string): string[] {
  const problems: string[] = [];
  for (const wp of packages) for (const entry of wp.spec.skillLock ?? []) {
    if (!entry.bundleDigest) continue;
    const { problem } = snapshotFor(entry.bundleDigest, entry.bundle, store, root);
    if (problem) problems.push(`${wp.metadata.id} ${entry.id}: ${problem}`);
  }
  return problems;
}
