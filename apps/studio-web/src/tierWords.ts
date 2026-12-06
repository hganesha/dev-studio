/** Plain words for an attempt's model tier and where it came from (remediation item 7.7). Shared by the run view and the plan. */
export interface AttemptTier { tier: string; model?: string; effort?: string; escalated?: boolean; ignored?: string; source?: string; sourceId?: string }

export function tierChoiceWords(t: AttemptTier): string {
  return `${t.tier} tier · ${t.model ?? "default model"}${t.effort ? `, effort ${t.effort}` : ""}${t.escalated ? " (one tier up after a failed check)" : ""}`;
}

export function tierSourceWords(t: AttemptTier): string {
  switch (t.source) {
    case "package": return "pinned on the step";
    case "runner": return `defaults of runner ${t.sourceId ?? ""}`.trim();
    case "environment": return `defaults of environment ${t.sourceId ?? ""}`.trim();
    case "repository": return `defaults of repository ${t.sourceId ?? ""}`.trim();
    case "project": return `defaults of project ${t.sourceId ?? ""}`.trim();
    case "workspace": return `defaults of Studio workspace ${t.sourceId ?? ""}`.trim();
    case "profile": return "the plan's execution profile"; // wave2-B2
    case "table": return "the model tier table in Settings";
    default: return "the model tier table";
  }
}
