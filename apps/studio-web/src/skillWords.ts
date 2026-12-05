/**
 * Plain words for a bundled skill's evidence (docs/workchunk-b-scope-and-skills.md B3.6). Shared by Run and Review, so a
 * task-brief fallback is labelled the same way in both. Types are structural, so this file imports nothing from the server.
 */
export interface SkillFacts {
  skillId: string; version: string; bundleDigest: string; bindingPolicy: string; integrationId: string;
  resolution: { route: string; binding?: { kind: string; integrationId: string; stagedPath?: string }; candidates: { binding: { integrationId: string; kind: string }; outcome: string; reason: string }[];
    fallbackReason?: string; blockedReason?: string };
  staged: { state: string; path?: string; digest?: string; readOnly?: boolean; intactAfterRun?: boolean; detail: string };
  advertised: { state: string; detail: string };
  invocation: { requested: boolean; requestedVia?: string; observed: string; proof?: string; detail: string };
  verified: { state: string; verifier?: string; detail: string };
}

export const POLICY_WORDS: Record<string, string> = {
  "native-required": "Native required: stop before launch if no native binding fits",
  "brief-fallback-allowed": "Task brief fallback allowed: run the procedure from the brief and say so",
};

const sentence = (text: string) => text ? text[0].toUpperCase() + text.slice(1) : text;

/** One line on how the skill reached the agent. */
export function skillRouteWords(f: SkillFacts): string {
  const r = f.resolution;
  if (r.route === "native") return `Native ${r.binding?.kind === "skill-file" ? "skill file" : r.binding?.kind ?? "binding"} on ${f.integrationId}${r.binding?.stagedPath ? ` at ${r.binding.stagedPath}` : ""}`;
  if (r.route === "blocked") return `Blocked before launch: ${r.blockedReason ?? "no eligible binding"}`;
  return r.fallbackReason ? `Task brief fallback: ${r.fallbackReason}` : `Task brief (approved binding for ${f.integrationId})`;
}

/** The four separate facts, in order, each with a tone: done, attention or neutral (not shown, not observable). */
export function skillFactWords(f: SkillFacts): { label: string; tone: "done" | "attention" | "neutral"; text: string }[] {
  const staged = f.staged.state === "staged"
    ? { tone: f.staged.intactAfterRun === false ? "attention" as const : "done" as const,
      text: `Staged at ${f.staged.path}${f.staged.readOnly ? ", read-only" : ""}${f.staged.intactAfterRun === false ? "; changed during the run" : f.staged.intactAfterRun ? "; unchanged after the run" : ""}` }
    : { tone: "neutral" as const, text: `Not staged: ${f.staged.detail}` };
  const advertised = { tone: f.advertised.state === "advertised" ? "done" as const : "neutral" as const,
    text: f.advertised.state === "advertised" ? `Advertised: ${f.advertised.detail}` : f.advertised.state === "not-advertised" ? `Not advertised: ${f.advertised.detail}` : sentence(f.advertised.detail) };
  const requested = f.invocation.requested ? `Requested via ${f.invocation.requestedVia ?? "the task brief"}` : "Not requested";
  const observed = f.invocation.observed === "observed" ? `observed (${f.invocation.proof ?? f.invocation.detail})`
    : f.invocation.observed === "not-observed" ? `not observed: ${f.invocation.detail}` : f.invocation.detail;
  const invocation = { tone: f.invocation.observed === "observed" ? "done" as const : f.invocation.observed === "not-observed" ? "attention" as const : "neutral" as const,
    text: `${requested}; ${observed}` };
  const verified = { tone: f.verified.state === "passed" ? "done" as const : f.verified.state === "failed" ? "attention" as const : "neutral" as const,
    text: `${f.verified.state === "passed" ? "Passed" : f.verified.state === "failed" ? "Failed" : "Not run"}${f.verified.verifier ? ` (${f.verified.verifier})` : ""}: ${f.verified.detail}` };
  return [{ label: "Staged", ...staged }, { label: "Advertised", ...advertised }, { label: "Invocation", ...invocation }, { label: "Verified", ...verified }];
}
