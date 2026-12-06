import type { HarnessId, HarnessIntegrationId } from "../contracts/index.ts";
import { satisfies } from "../common/semver.ts"; // wave2-B4

/** App Server skills/list, typed input and review/start certified together on Studio's registry pin. */
export const CODEX_BINDING_VERSION = "0.173.0";
export const supportsCodexBindings = (version?: string) =>
  !!version && satisfies(version.match(/^\d+\.\d+\.\d+/)?.[0] ?? "", ">=" + CODEX_BINDING_VERSION);

/**
 * Where each harness integration discovers a staged skill inside the checkout, and what Studio can observe of it loading
 * (docs/workchunk-b-scope-and-skills.md B3.4 and B3.5). An integration missing here has no certified discovery path, so
 * its skills run from the task brief.
 */
export const SKILL_DISCOVERY: Partial<Record<HarnessIntegrationId, {
  root: string; observation: "tool-event" | "none"; note: string;
  /** wave2-B4: the earliest harness version that discovers skills here; an older or unknown version runs the skill from the brief */
  minVersion?: string;
  /** wave2-B4: where the root and the minimum version were confirmed */
  sources?: string[];
}>> = {
  "claude.acp": { root: ".claude/skills", observation: "none",
    note: "Claude Agent ACP exposes the skill kind and SKILL.md path through its AIR metadata. A command name alone is ambiguous.",
    sources: ["https://github.com/agentclientprotocol/claude-agent-acp/blob/main/src/slash-commands.ts"] },
  "pi.acp": { root: ".agents/skills", observation: "none",
    note: "Pi exposes /skill:name commands. The bridge omits their source paths, so names alone cannot prove a staged skill loaded.",
    sources: ["https://github.com/svkozak/pi-acp", "https://docs.pi.dev/latest/skills"] },
  "claude.cli": { root: ".claude/skills", observation: "tool-event",
    note: "Claude Code project skills; a normalized Read tool event on the staged SKILL.md shows the load" },
  "codex.app-server": { root: ".agents/skills", observation: "none", note: "Repository skills appear in skills/list. A completed, successful read of the approved SKILL.md can prove loading.",
    sources: ["https://developers.openai.com/codex/app-server", "https://developers.openai.com/codex/skills"] },
  "codex.exec": { root: ".agents/skills", observation: "none", note: "Codex repository skills; the exec stream does not report skill loads" },
  "fixture.cli": { root: ".claude/skills", observation: "none",
    note: "the conformance fixture uses the Claude layout (a certified workspace-local layout); it does not load skills" },
  "fixture.acp": { root: ".claude/skills", observation: "none",
    note: "the scripted ACP fixture certifies matching command metadata and completed reads of staged files" },
  "opencode.acp": { root: ".opencode/skills", observation: "none", minVersion: "1.0.219",
    note: "OpenCode discovers project skills here. ACP v1 command names alone cannot establish their locked identity.",
    sources: ["https://opencode.ai/docs/skills/#discovery", "https://github.com/anomalyco/opencode/blob/v1.0.219/packages/opencode/src/skill/skill.ts"] },
  // wave2-B4: OpenCode and Pi on their CLI paths. Both seeds in registries/components predate these paths, so on today's
  // seeds a skill runs from the brief; the rows take effect once the upgraded seeds are confirmed (wave2-workchunks.md §6).
  "opencode.cli": { root: ".opencode/skills", observation: "none", minVersion: "1.0.219",
    note: "OpenCode project skills, loaded with its skill tool; Studio does not yet normalize that tool event, so a load is not observable",
    sources: [
      "https://opencode.ai/docs/skills/ (project skills in .opencode/skills/<id>/SKILL.md)",
      "https://github.com/anomalyco/opencode/blob/v1.0.219/packages/opencode/src/skill/skill.ts (scans {skill,skills}/**/SKILL.md; v1.0.190 to v1.0.218 scan only .opencode/skill)",
    ] },
  "pi.cli": { root: ".agents/skills", observation: "none", minVersion: "0.54.0",
    note: "Pi project skills in the shared Agent Skills location; Pi reads SKILL.md when a task matches, which Studio does not yet observe",
    sources: [
      "https://docs.pi.dev/latest/skills (project .agents/skills/ directories, searched from the working directory up)",
      "https://github.com/earendil-works/pi/blob/main/packages/coding-agent/CHANGELOG.md (0.54.0 adds default discovery of .agents/skills)",
    ] },
};

/**
 * wave2-B4: why this harness version would not discover a staged skill, or undefined when it would (or the row names no
 * minimum). An unknown version counts as too old, so the brief is the route.
 */
export function discoveryVersionGap(integrationId: HarnessIntegrationId, version: string | undefined): string | undefined {
  const row = SKILL_DISCOVERY[integrationId];
  if (!row?.minVersion) return undefined;
  const harness = integrationId.split(".")[0];
  const exact = version?.match(/^\d+\.\d+\.\d+/)?.[0];
  if (!exact) return `the ${harness} version is not known; ${integrationId} discovers staged skills from ${row.minVersion}`;
  return satisfies(exact, `>=${row.minVersion}`) ? undefined : `${harness} ${exact} predates skill discovery in ${row.root} (${row.minVersion} or later)`;
}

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
 * one for this harness, else the harness's CLI path. The engine resolves again with the negotiated integration and worker version
 * before it stages any files.
 */
export function integrationFor(harness: HarnessId, active?: HarnessIntegrationId | null): HarnessIntegrationId {
  if (active && active.startsWith(`${harness}.`)) return active;
  return harness === "codex" ? "codex.exec" : `${harness}.cli` as HarnessIntegrationId;
}
