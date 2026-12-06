import type { ExecutionAttempt, ExecutionEvidence } from "../../../packages/contracts/index.ts";

/** "sha256:abcdef…" or a long id, shortened for display. */
const short = (s: string, n: number) => (s.startsWith("sha256:") ? s.slice(7, 7 + n) : s.length > n + 3 ? s.slice(0, n) + "…" : s);

/** The rows of Review's "Execution inputs and provenance" disclosure, in order. */
export const PROVENANCE_LABELS = ["Source commit", "Result commit", "Step revision", "Agent", "Model", "Model tier", "Task brief", "Runner", "Network",
  "Environment", "Image", "Context", "Policy decision", "Upstream inputs", "Resources"] as const;

/**
 * What went into an attempt and where it came from, as recorded. A value that was not recorded is `undefined`, so the view
 * can say "Not recorded" instead of leaving the row out or guessing a default.
 */
export function provenanceRows(attempt: Partial<ExecutionAttempt> | undefined, ev: Partial<ExecutionEvidence>,
  environment?: { compiled?: { logicalPlan?: { security?: { network?: string } } } } | null): [typeof PROVENANCE_LABELS[number], string | undefined][] {
  const tier = attempt?.modelTier;
  const brief = ev.brief?.promptRefs.find(r => r.id === "dispatch.task-brief");
  const source = ev.sourceBaseline || attempt?.sourceBaseline;
  const upstream = attempt?.dependencyInputs ?? [];
  const usage = ev.resourceUsage;
  return [
    ["Source commit", source ? short(source, 12) : undefined],
    ["Result commit", ev.resultCommit ? short(ev.resultCommit, 12) : undefined],
    ["Step revision", ev.workPackageRevision ? `revision ${ev.workPackageRevision}` : undefined],
    ["Agent", attempt?.harness ? `${attempt.harness}${ev.harnessVersion ? ` · ${ev.harnessVersion}` : ""}` : ev.harnessVersion || undefined],
    ["Model", ev.modelIdentifier ?? tier?.model],
    ["Model tier", tier ? `${tier.tier}${tier.escalated ? " (raised after a failed check)" : ""}${tier.ignored ? ` · ${tier.ignored}` : ""}` : undefined],
    ["Task brief", ev.brief ? `${brief?.revision ? `revision ${brief.revision}` : "default"}${ev.brief.variant ? `, variant “${ev.brief.variant}”` : ""}` : undefined],
    ["Runner", attempt?.placement ? `${attempt.placement.runnerId} · ${attempt.placement.runtime}` : undefined],
    ["Network", attempt?.dispatchOptions?.network ?? environment?.compiled?.logicalPlan?.security?.network],
    ["Environment", ev.environmentDigest ? short(ev.environmentDigest, 16) : undefined],
    ["Image", ev.imageDigest ? short(ev.imageDigest, 16) : undefined],
    ["Context", ev.contextDigest ? short(ev.contextDigest, 16) : undefined],
    ["Policy decision", ev.policyDecisionRef || undefined],
    ["Upstream inputs", upstream.length ? upstream.map(u => `${u.package} (${u.condition}${u.commit ? ` @ ${short(u.commit, 8)}` : ""})`).join(", ") : "None"],
    ["Resources", usage ? `${usage.wallSeconds}s wall · ${usage.cpu} vCPU · ${usage.memoryGB} GB` : undefined],
  ];
}
