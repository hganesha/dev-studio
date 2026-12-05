import React, { useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { Btn, Field, time } from "../ui";
import type { PromptRef } from "../../../../packages/contracts/index.ts";

/**
 * Named prompt variants on real work (docs/prompt-plan.md §4.5): a "Planning prompt" choice when a task is planned or
 * planned again, and a "Brief wording" choice when steps start. The plan or the run records which one it used. Nothing is
 * shown until someone names a variant in Settings → Prompts.
 */

/** Variant names of a prompt, from the prompt list. */
export function usePromptVariants(promptId: string): string[] {
  const [rows] = useApi<{ id: string; variants: Record<string, number> }[]>("/prompts");
  return Object.keys(rows?.find(row => row.id === promptId)?.variants ?? {});
}

export function PromptVariantSelect({ promptId, label, hint, value, onChange }: { promptId: string; label: string; hint?: string; value?: string; onChange: (v: string | undefined) => void }) {
  const variants = usePromptVariants(promptId);
  if (!variants.length) return null;
  return <Field label={label} hint={hint}>
    <select aria-label={label} value={value ?? ""} onChange={e => onChange(e.target.value || undefined)}>
      <option value="">The one in use</option>
      {variants.map(v => <option key={v} value={v}>Variant “{v}”</option>)}
    </select>
  </Field>;
}

interface PlanRevision {
  id: string; revision: number; createdAt: string; planner: string; approved: boolean; promptRefs: PromptRef[]; promptVariant: string | null; layers: number;
  packages: { id: string; title: string; writable: string[]; dependsOn: string[] }[];
}

const promptWords = (plan: PlanRevision) => {
  const ref = plan.promptRefs.find(r => r.id === "planning.decompose");
  if (!ref) return "standard plan, no model";
  return plan.promptVariant ? `variant “${plan.promptVariant}” (revision ${ref.revision})` : ref.revision ? `revision ${ref.revision}` : "default";
};

/**
 * Every plan revision of a task side by side, with the planning prompt each was made from, and "Plan again" with a chosen
 * variant while the current plan is still a draft.
 */
export function PlanRevisions({ initiativeId, planId, canReplan, reload }: { initiativeId: string; planId: string; canReplan: boolean; reload: () => void }) {
  const [plans, , load] = useApi<PlanRevision[]>(`/initiatives/${initiativeId}/plan-revisions`, { deps: [planId] });
  const [variant, setVariant] = useState<string | undefined>();
  const { busy, run } = useAction();
  if (!plans) return null;
  return <section className="stack" style={{ gap: 10, marginBottom: 12 }} aria-label="Plan revisions">
    <h4 style={{ margin: 0 }}>Plan revisions</h4>
    {plans.length > 1 && <div className="tbl-wrap"><table className="tbl">
      <thead><tr><th>Revision</th><th>Planning prompt</th><th>Steps</th><th>Layers</th><th>Step titles</th></tr></thead>
      <tbody>{plans.map(p => <tr key={p.id} className={p.id === planId ? "active" : undefined}>
        <td>{p.revision}{p.id === planId ? " (current)" : ""}<div className="dim">{time(p.createdAt)}</div></td>
        <td>{promptWords(p)}</td><td>{p.packages.length}</td><td>{p.layers}</td>
        <td className="muted">{p.packages.map(w => w.title).join(" · ")}</td>
      </tr>)}</tbody>
    </table></div>}
    {plans.length <= 1 && <p className="dim" style={{ margin: 0 }}>Made with the planning prompt’s {plans[0] ? promptWords(plans[0]) : "default"}. Plan again with a variant to compare.</p>}
    {canReplan && <div className="row gap wrap" style={{ alignItems: "flex-end" }}>
      <PromptVariantSelect promptId="planning.decompose" label="Planning prompt" value={variant} onChange={setVariant} />
      <div className="field"><Btn busy={busy === "Plan again"} onClick={() => run("Plan again", () => api(`/initiatives/${initiativeId}/plan`, { planningVariant: variant }), () => { void load(); reload(); })}>Plan again</Btn></div>
    </div>}
  </section>;
}
