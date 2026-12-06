import React from "react";
import { Badge } from "./ui";
import { ELIGIBILITY_LABEL, type Eligibility, type EligibilityVerdict } from "./runnerReadiness";

// wave2-B5: the four eligibility words, shown the same way on Environments, Settings → Environments and Runners
export const ELIGIBILITY_TONE: Record<Eligibility, "done" | "neutral" | "attention"> = {
  "can-run": "done", "waiting-capacity": "neutral", "runner-offline": "attention", "needs-setup": "attention",
};

export function EligibilityBadge({ verdict }: { verdict: EligibilityVerdict }) {
  return <span className="eligibility" title={verdict.reason}><Badge tone={ELIGIBILITY_TONE[verdict.state]}>{ELIGIBILITY_LABEL[verdict.state]}</Badge></span>;
}
