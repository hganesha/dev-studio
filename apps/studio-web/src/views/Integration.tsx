import React, { useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { ago, Badge, Btn, Card, Empty, Page, Table } from "../ui";

const STEPS = ["collect", "verify", "reconcile", "integrate", "validate", "review", "publish", "deliver"];

export function Integration() {
  const [batches, , reload] = useApi<any[]>("/integration/batches", { poll: 2500 });
  const [deliveries] = useApi<any[]>("/deliveries", { poll: 4000 });
  const [inits] = useApi<any[]>("/initiatives");
  const [ini, setIni] = useState("");
  const [strategy, setStrategy] = useState("");
  const { busy, run } = useAction();
  const title = (id: string) => inits?.find((i) => i.id === id)?.title ?? id;

  return (
    <Page title="Integration & Delivery" subtitle="Collect → Verify → Reconcile → Integrate → Validate → Review → Publish → Deliver. Agents never push or open PRs; the platform does, after evidence."
      actions={<>
        <select value={ini} onChange={(e) => setIni(e.target.value)} style={{ width: 220 }}><option value="">Select initiative…</option>{(inits ?? []).map((i) => <option key={i.id} value={i.id}>{i.title}</option>)}</select>
        <select value={strategy} onChange={(e) => setStrategy(e.target.value)} style={{ width: 150 }}><option value="">Repository default</option><option value="local-commit">Local commit</option><option value="patch-bundle">Patch bundle</option><option value="pull-request">GitHub draft pull request</option></select>
        <Btn kind="primary" disabled={!ini} busy={busy === "Enqueue"} onClick={() => run("Enqueue", () => api("/integration/enqueue", { initiativeId: ini, strategy: strategy || undefined }), reload)}>Enqueue integration</Btn>
      </>}>
      <div className="stack">
        {(batches ?? []).length === 0 && <Card><Empty>No integration batches. Verified work packages reach <b>IntegrationQueued</b>; enqueue them here or from the planning canvas.</Empty></Card>}
        {(batches ?? []).map((b) => {
          const done = Object.fromEntries(b.steps.map((s: any) => [s.step, s]));
          return <Card key={b.id} title={<>{title(b.initiativeId)} <span className="dim mono" style={{ fontWeight: 400 }}>{b.id}</span></>} extra={<div className="row gap"><Badge>{b.state}</Badge><span className="dim">{ago(b.createdAt)}</span>{["queued", "failed", "validated"].includes(b.state) && <Btn small busy={busy === "Retry"} onClick={() => run("Retry", () => api(`/delivery/${b.id}/publish`, {}), reload)}>Retry</Btn>}</div>}>
            <div className="layer-flow" style={{ marginBottom: 12 }}>{STEPS.map((s, i) => <React.Fragment key={s}>{i > 0 && <span className="arrow">→</span>}<span className={`step ${done[s] ? (done[s].ok ? "ok" : "bad") : ""}`}>{done[s] ? (done[s].ok ? "✓ " : "✗ ") : ""}{s}</span></React.Fragment>)}</div>
            {b.steps.map((s: any, i: number) => <div key={i} style={{ marginBottom: 4 }}><span className={s.ok ? "check-ok" : "check-bad"}>{s.ok ? "✓" : "✗"}</span> <b style={{ display: "inline-block", width: 84 }}>{s.step}</b><span className="muted">{s.detail}</span></div>)}
          </Card>;
        })}
        <Card title="Deliveries" pad={false}>
          <Table rows={deliveries ?? []} empty="Nothing delivered yet." cols={[
            { k: "id", h: "Delivery", r: (d) => <span className="mono">{d.id}</span> }, { k: "strategy", h: "Strategy", r: (d) => <span className="chip">{d.strategy}</span> },
            { k: "outcome", h: "Outcome", r: (d) => <Badge>{d.outcome}</Badge> }, { k: "ref", h: "Ref", r: (d) => d.pullRequest?.url ? <a href={d.pullRequest.url} target="_blank" rel="noreferrer">Open draft pull request</a>
              : d.artifact ? <a href={`/api/artifacts/${d.artifact.digest.slice(7)}`} target="_blank" rel="noreferrer">
              {d.strategy === "findings-report" ? "Open findings" : "Open patch"}
            </a> : <span className="mono">{d.ref}</span> },
            { k: "detail", h: "Detail", r: (d) => <span className="dim">{d.destinationPath ?? d.detail}</span> }, { k: "createdAt", h: "When", r: (d) => ago(d.createdAt) }]} />
        </Card>
      </div>
    </Page>
  );
}
