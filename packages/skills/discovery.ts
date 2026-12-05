import type { HarnessId } from "../contracts/index.ts";

/**
 * Where each harness integration discovers a staged skill inside the checkout, and what Studio can observe of it loading
 * (docs/workchunk-b-scope-and-skills.md B3.4 and B3.5). An integration missing here has no certified discovery path, so
 * its skills run from the task brief.
 *
 * Keys are integration IDs (docs/workchunks.md §3). TODO(wave1-merge): key by HarnessIntegrationId from chunk A.
 */
export const SKILL_DISCOVERY: Record<string, { root: string; observation: "tool-event" | "none"; note: string }> = {
  "claude.cli": { root: ".claude/skills", observation: "tool-event",
    note: "Claude Code project skills; a normalized Read tool event on the staged SKILL.md shows the load" },
  "codex.app-server": { root: ".agents/skills", observation: "none", note: "Codex repository skills; skills/list is wave 2" },
  "codex.exec": { root: ".agents/skills", observation: "none", note: "Codex repository skills; the exec stream does not report skill loads" },
  "fixture.cli": { root: ".claude/skills", observation: "none",
    note: "the conformance fixture uses the Claude layout (a certified workspace-local layout); it does not load skills" },
};

/** Checkout-relative directory a bundle named `name` is staged into for an integration, or undefined when there is none. */
export function discoveryPath(integrationId: string, name: string): string | undefined {
  const entry = SKILL_DISCOVERY[integrationId];
  return entry ? `${entry.root}/${name}` : undefined;
}

/** What can prove a staged skill was loaded on this integration. */
export const loadObservation = (integrationId: string) => SKILL_DISCOVERY[integrationId]?.observation ?? "none";

/**
 * The integration an attempt runs on, from its harness and the integration the adapter reports as active.
 * TODO(wave1-merge): read ExecutionAttempt.integration (chunk A) instead of deriving it here.
 */
export function integrationFor(harness: HarnessId, activeIntegration?: string | null): string {
  switch (harness) {
    case "claude": return "claude.cli";
    case "codex": return /app server/i.test(activeIntegration ?? "") ? "codex.app-server" : "codex.exec";
    case "opencode": return "opencode.cli";
    case "pi": return "pi.cli";
    case "fixture": return "fixture.cli";
  }
}
