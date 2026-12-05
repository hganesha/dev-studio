import type { HarnessId, HarnessIntegrationId } from "../contracts/index.ts";

/**
 * Where each harness integration discovers a staged skill inside the checkout, and what Studio can observe of it loading
 * (docs/workchunk-b-scope-and-skills.md B3.4 and B3.5). An integration missing here has no certified discovery path, so
 * its skills run from the task brief.
 */
export const SKILL_DISCOVERY: Partial<Record<HarnessIntegrationId, { root: string; observation: "tool-event" | "none"; note: string }>> = {
  "claude.cli": { root: ".claude/skills", observation: "tool-event",
    note: "Claude Code project skills; a normalized Read tool event on the staged SKILL.md shows the load" },
  "codex.app-server": { root: ".agents/skills", observation: "none", note: "Codex repository skills; skills/list is wave 2" },
  "codex.exec": { root: ".agents/skills", observation: "none", note: "Codex repository skills; the exec stream does not report skill loads" },
  "fixture.cli": { root: ".claude/skills", observation: "none",
    note: "the conformance fixture uses the Claude layout (a certified workspace-local layout); it does not load skills" },
  "fixture.acp": { root: ".claude/skills", observation: "none",
    note: "the scripted ACP fixture uses the same workspace-local layout as fixture.cli; it does not load skills" },
};

/** Checkout-relative directory a bundle named `name` is staged into for an integration, or undefined when there is none. */
export function discoveryPath(integrationId: HarnessIntegrationId, name: string): string | undefined {
  const entry = SKILL_DISCOVERY[integrationId];
  return entry ? `${entry.root}/${name}` : undefined;
}

/** What can prove a staged skill was loaded on this integration. */
export const loadObservation = (integrationId: HarnessIntegrationId) => SKILL_DISCOVERY[integrationId]?.observation ?? "none";

/** True when two integrations stage skills into the same discovery root (so a staged copy serves both). */
export const sameDiscoveryRoot = (a: HarnessIntegrationId, b: HarnessIntegrationId) =>
  (SKILL_DISCOVERY[a]?.root ?? null) === (SKILL_DISCOVERY[b]?.root ?? null);

/**
 * The integration skills are resolved against before the runner is probed: the adapter's active integration when it reports
 * one for this harness, else the harness's CLI path. The engine re-checks it against the negotiated launch descriptor
 * (`SkillAttempt.retarget`) before the harness starts.
 */
export function integrationFor(harness: HarnessId, active?: HarnessIntegrationId | null): HarnessIntegrationId {
  if (active && active.startsWith(`${harness}.`)) return active;
  return harness === "codex" ? "codex.exec" : `${harness}.cli` as HarnessIntegrationId;
}
