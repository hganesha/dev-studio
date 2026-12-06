import React from "react";
import { api } from "../api";
import { useAction } from "../hooks";
import { Btn, short } from "../ui";
import type { SkillBindingPolicy, WorkPackage } from "../../../../packages/contracts/index.ts";
import { POLICY_WORDS } from "../skillWords";

const POLICIES: { id: SkillBindingPolicy; label: string }[] = [
  { id: "brief-fallback-allowed", label: "Allow task brief" }, { id: "native-required", label: "Require native" },
];

/**
 * The skills a step locks, in the Plan drawer (docs/workchunk-b-scope-and-skills.md B3.6). A bundled skill shows its bundle
 * digest and binding policy, which an approver may change until the plan is approved. Skills without a bundle run from the
 * task brief, as every plan before bundles did.
 */
export function StepSkills({ wp, plan, planId, reload }: { wp: WorkPackage; plan: { approved?: boolean } | undefined; planId: string; reload: () => void }) {
  const { busy, run } = useAction();
  const locks = wp.spec.skillLock ?? [];
  // wave2-B4: skills the step took from a project or repository skill profile, which an approver may drop or reorder
  const profile = wp.spec.profileSkills ?? [];
  const order = profile.map(o => o.skill);
  const setOrder = (label: string, next: string[]) => run(label, () => api(`/plans/${planId}/packages/${wp.metadata.id}/skill-profile`, { skills: next }), reload);
  if (!locks.length) return null;
  return <section><h4 style={{ marginTop: 0 }}>Skills</h4>
    <div className="stack" style={{ gap: 10 }}>{locks.map(lock => {
      const policy = lock.bindingPolicy ?? "brief-fallback-allowed";
      const origin = profile.find(o => o.skill === lock.id); // wave2-B4
      const at = order.indexOf(lock.id);
      return <div key={lock.id}>
        <div><span className="mono">{lock.id}@{lock.version}</span> <span className="dim mono" title={lock.digest}>{short(lock.digest, 10)}</span></div>
        {origin && <div className="dim">From the {origin.source === "project" ? "project" : "repository"} skill profile, step {at + 1} of {order.length}.</div>}
        {!lock.bundleDigest ? <div className="dim">Runs from the task brief: this skill has no bundle.</div> : <>
          <div className="dim">Bundle <span className="mono">{lock.bundle}</span> <span className="mono" title={lock.bundleDigest}>{short(lock.bundleDigest, 10)}</span> · {POLICY_WORDS[policy]}</div>
          {plan?.approved ? <div className="dim">The binding policy is chosen before the plan is approved.</div>
            : <div className="row gap wrap" role="group" aria-label={`Binding policy for ${lock.id}`} style={{ marginTop: 4 }}>
              {POLICIES.map(p => <Btn key={p.id} small kind={p.id === policy ? "primary" : "default"} disabled={p.id === policy} busy={busy === `${lock.id}: ${p.label}`}
                onClick={() => run(`${lock.id}: ${p.label}`, () => api(`/plans/${planId}/packages/${wp.metadata.id}/skills/${encodeURIComponent(lock.id)}/binding-policy`, { policy: p.id }), reload)}>{p.label}</Btn>)}
            </div>}
        </>}
        {origin && !plan?.approved && <div className="row gap wrap" role="group" aria-label={`Profile order for ${lock.id}`} style={{ marginTop: 4 }}>
          <Btn small kind="ghost" disabled={at === 0} busy={busy === `Move ${lock.id} earlier`}
            onClick={() => setOrder(`Move ${lock.id} earlier`, order.map((id, i) => i === at - 1 ? lock.id : i === at ? order[at - 1] : id))}>Move earlier</Btn>
          <Btn small kind="ghost" disabled={at === order.length - 1} busy={busy === `Move ${lock.id} later`}
            onClick={() => setOrder(`Move ${lock.id} later`, order.map((id, i) => i === at + 1 ? lock.id : i === at ? order[at + 1] : id))}>Move later</Btn>
          <Btn small kind="ghost" busy={busy === `Drop ${lock.id}`} onClick={() => setOrder(`Drop ${lock.id}`, order.filter(id => id !== lock.id))}>Drop from this step</Btn>
        </div>}
      </div>;
    })}</div>
  </section>;
}
