import React from "react";
import { Badge, Card, Disclosure, short } from "../ui";
import { skillFactWords, skillRouteWords, type SkillFacts } from "../skillWords";

/**
 * An attempt's bundled skills in Run and Review (docs/workchunk-b-scope-and-skills.md B3.6): the resolved binding, the
 * fallback reason when the task brief carried the skill, and the four separate facts. Renders nothing for attempts whose
 * plans lock no bundle.
 */
export function SkillEvidence({ evidence, card = true }: { evidence?: SkillFacts[]; card?: boolean }) {
  if (!evidence?.length) return null;
  const body = <div className="stack" style={{ gap: 12 }}>{evidence.map(f => {
    const tone = f.resolution.route === "native" ? "done" : f.resolution.route === "blocked" ? "attention" : "neutral";
    return <div key={f.skillId}>
      <div className="row gap wrap"><b className="mono">{f.skillId}@{f.version}</b>
        <Badge tone={tone}>{f.resolution.route === "native" ? "Native" : f.resolution.route === "blocked" ? "Blocked" : f.resolution.fallbackReason ? "Task brief fallback" : "Task brief"}</Badge></div>
      <div className="muted">{skillRouteWords(f)}</div>
      <div className="stack" style={{ gap: 4, marginTop: 6 }}>{skillFactWords(f).map(fact =>
        <div key={fact.label}><Badge tone={fact.tone}>{fact.label}</Badge> <span className={fact.tone === "neutral" ? "dim" : undefined}>{fact.text}</span></div>)}</div>
      <Disclosure summary="Bindings considered">
        {f.resolution.candidates.length === 0 ? <p className="dim">No binding was considered: {f.resolution.fallbackReason ?? f.resolution.blockedReason ?? "the bundle was unavailable"}.</p>
          : f.resolution.candidates.map((c, i) => <div key={i}><span className="mono">{c.binding.integrationId}</span> {c.binding.kind} · <b>{c.outcome}</b> <span className="dim">— {c.reason}</span></div>)}
        <p className="dim">Policy {f.bindingPolicy} · bundle <span className="mono" title={f.bundleDigest}>{short(f.bundleDigest, 12)}</span> · integration {f.integrationId}</p>
      </Disclosure>
    </div>;
  })}</div>;
  return card ? <Card title="Skills">{body}</Card> : <section><h4>Skills</h4>{body}</section>;
}
