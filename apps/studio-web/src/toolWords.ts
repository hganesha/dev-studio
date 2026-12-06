import type { ToolInvocation } from "../../../packages/contracts/index.ts";

/**
 * Plain words for Studio tool evidence (docs/workchunk-w2b-connections-and-ci.md B5.3, rendered at the wave 2 merge). The
 * reasons come from `compileToolManifest` (packages/studio-tools/registry.ts); each says what stopped the tool and what to do.
 */

/**
 * The integrations a required Studio tool can attach to, on native, Docker and pull runners alike. It mirrors
 * `STUDIO_TOOL_ATTACHMENTS` in packages/studio-tools/registry.ts (wave 3 chunk A), which the browser bundle cannot import;
 * tests/ui-flow.test.ts checks that the two agree.
 */
export const TOOL_INTEGRATIONS = ["fixture.cli", "fixture.acp", "claude.cli", "claude.acp", "codex.app-server", "codex.exec", "opencode.cli", "opencode.acp"] as const;

/** How a call reached Studio, for the Tools disclosure. */
export const RELAY_WORDS: Record<"docker" | "runner", string> = { docker: "relayed out of the Docker container", runner: "relayed through the pull runner" };

export function isToolReason(reason: string) {
  return /Studio tool/.test(reason);
}

/** What a manifest block reason means for the person reading Run, and what they can do about it. */
export function toolReasonWords(reason: string): string {
  if (/upgrade the runner/.test(reason)) {
    return "This pull runner is older than the tool relay. Upgrade the runner, run the step on another runner, or make a new plan that marks the tool optional.";
  }
  if (/no relay on/.test(reason)) {
    return "Studio could not open its tool relay on this runtime. Try the step again, run it on another runner, or make a new plan that marks the tool optional.";
  }
  if (/cannot attach to/.test(reason)) {
    return `Studio can attach its tools to ${TOOL_INTEGRATIONS.join(", ")}. ` +
      "Choose one of those for this agent in Settings → Agents, or make a new plan that marks the tool optional.";
  }
  if (/missing from the registry/.test(reason)) return "The plan grants a tool this Studio does not have. Make a new plan.";
  if (/version or schema mismatch/.test(reason)) {
    return "The tool has changed since the plan was approved. Make a new plan, so an approver sees the tool as it is now.";
  }
  if (/approved plan digest/.test(reason)) {
    return "Tool grants count only on an approved plan that has not changed since. Approve the plan again.";
  }
  return reason;
}

export const OUTCOME_WORDS: Record<ToolInvocation["outcome"], { label: string; tone: string }> = {
  succeeded: { label: "Succeeded", tone: "done" },
  denied: { label: "Refused", tone: "attention" },
  failed: { label: "Failed", tone: "attention" },
};

const KB = 1024;
export function bytesWords(n: number) {
  return n < KB ? `${n} B` : `${(n / KB).toFixed(n < 10 * KB ? 1 : 0)} KB`;
}

/** "3 calls, 2 succeeded, 1 refused". */
export function callsWords(invocations: Pick<ToolInvocation, "outcome">[]) {
  if (!invocations.length) return "no calls";
  const count = (o: ToolInvocation["outcome"]) => invocations.filter(i => i.outcome === o).length;
  const parts = [`${invocations.length} call${invocations.length === 1 ? "" : "s"}`];
  for (const o of ["succeeded", "denied", "failed"] as const) if (count(o)) parts.push(`${count(o)} ${OUTCOME_WORDS[o].label.toLowerCase()}`);
  return parts.join(", ");
}
