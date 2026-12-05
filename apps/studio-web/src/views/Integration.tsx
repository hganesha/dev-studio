import React from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { ago, Badge, Btn, Card, Disclosure, Empty, Table } from "../ui";
import type { InitiativeSummary } from "../../../../packages/workflow-runtime/summary.ts";

const STEPS: [string, string][] = [["collect", "Gather"], ["verify", "Verify"], ["reconcile", "Reconcile"], ["integrate", "Combine"], ["validate", "Re-check"], ["review", "Review"], ["publish", "Publish"], ["deliver", "Deliver"]];
const STRATEGY: Record<string, string> = { "local-commit": "Local branch", "patch-bundle": "Patch file", "pull-request": "Draft pull request", "findings-report": "Findings report" };
const BATCH: Record<string, string> = { queued: "Queued", integrating: "Combining", validated: "Checked", published: "Delivered", failed: "Did not finish", conflict: "Conflict" };

/** The Deliver tab: how verified work is combined, re-checked and handed over. Agents never push; the platform does, after evidence. */
export function Integration({ summary }: { summary: InitiativeSummary }) {
  const [batches, , reload] = useApi<any[]>("/integration/batches", { poll: 2500 });
  const [deliveries] = useApi<any[]>("/deliveries", { poll: 4000 });
  const { busy, run } = useAction();
  const mine = (batches ?? []).filter(b => b.initiativeId === summary.initiativeId);
  const ids = new Set(mine.map(b => b.id));
  const delivered = (deliveries ?? []).filter(d => d.batchId && ids.has(d.batchId));
  const tone = (state: string) => state === "published" ? "done" : ["failed", "conflict"].includes(state) ? "attention" : "live";

  return <div className="stack">
    {summary.stage === "done" && summary.delivery && <div className="hero" role="status">
      <h2 style={{ margin: 0 }}>Delivered</h2>
      <p style={{ marginTop: 6 }}>{summary.delivery.detail}{summary.delivery.ref && <> · <span className="mono">{summary.delivery.ref.split("@")[0]}</span></>}</p>
    </div>}
    {!mine.length && summary.stage !== "done" && <Card><Empty>Nothing has been delivered yet. When the steps are reviewed, use “Deliver changes” above.</Empty></Card>}
    {mine.map((b, n) => {
      const done = Object.fromEntries(b.steps.map((s: any) => [s.step, s]));
      return <Card key={b.id} title={mine.length > 1 ? `Delivery ${mine.length - n}` : "Bringing the changes together"} extra={<div className="row gap"><Badge tone={tone(b.state)}>{BATCH[b.state] ?? b.state}</Badge><span className="dim">{ago(b.createdAt)}</span>
        {["queued", "failed", "validated"].includes(b.state) && <Btn small busy={busy === "Retry"} onClick={() => run("Retry", () => api(`/delivery/${b.id}/publish`, {}), reload)}>Try again</Btn>}</div>}>
        <div className="layer-flow">{STEPS.map(([id, label], i) => <React.Fragment key={id}>{i > 0 && <span className="arrow">→</span>}<span className={`step ${done[id] ? (done[id].ok ? "ok" : "bad") : ""}`}>{done[id] ? (done[id].ok ? "✓ " : "✗ ") : ""}{label}</span></React.Fragment>)}</div>
        <Disclosure summary="Step by step">
          {b.steps.map((s: any, i: number) => <div key={i} style={{ marginBottom: 4 }}><span className={s.ok ? "check-ok" : "check-bad"}>{s.ok ? "✓" : "✗"}</span> <b style={{ display: "inline-block", width: 84 }}>{s.step}</b><span className="muted">{s.detail}</span></div>)}
          <p className="dim mono" style={{ marginTop: 8 }}>{b.id}</p>
        </Disclosure>
      </Card>;
    })}
    {delivered.length > 0 && <Card title="Where it went" pad={false}>
      <Table rows={delivered} cols={[
        { k: "strategy", h: "How", r: (d) => STRATEGY[d.strategy] ?? d.strategy },
        { k: "outcome", h: "Result", r: (d) => <Badge>{d.outcome}</Badge> },
        { k: "ref", h: "Where", r: (d) => d.pullRequest?.url ? <a href={d.pullRequest.url} target="_blank" rel="noreferrer">Open draft pull request</a>
          : d.artifact ? <a href={`/api/artifacts/${d.artifact.digest.slice(7)}`} target="_blank" rel="noreferrer">{d.strategy === "findings-report" ? "Open findings" : "Open patch"}</a>
          : <span className="mono">{d.ref}</span> },
        { k: "detail", h: "Detail", r: (d) => <span className="dim">{d.destinationPath ?? d.detail}</span> },
        { k: "createdAt", h: "When", r: (d) => ago(d.createdAt) }]} />
    </Card>}
  </div>;
}
