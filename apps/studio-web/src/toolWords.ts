import type { ToolInvocation } from "../../../packages/contracts/index.ts";

/**
 * Plain words for Studio tool evidence (docs/workchunk-w2b-connections-and-ci.md B5.3, rendered at the wave 2 merge). The
 * reasons come from `compileToolManifest` (packages/studio-tools/registry.ts); each says what stopped the tool and what to do.
 */

/** Where a required Studio tool can reach the agent today: a native runner with one of these integrations. */
export const TOOL_INTEGRATIONS = ["fixture.cli", "claude.cli"] as const;

export function isToolReason(reason: string) {
  return /Studio tool/.test(reason);
}

/** What a manifest block reason means for the person reading Run, and what they can do about it. */
export function toolReasonWords(reason: string): string {
  if (/no relay on/.test(reason)) {
    return "Studio tools reach an agent only on a native runner for now; Docker and pull runners get a relay in a later release. " +
      "Run this step on a native runner, or make a new plan that marks the tool optional.";
  }
  if (/cannot attach to/.test(reason)) {
    return `Studio can attach its tools only to ${TOOL_INTEGRATIONS.join(" and ")} so far. ` +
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
