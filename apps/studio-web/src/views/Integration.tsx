import React from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { ago, Badge, Btn, Card, Disclosure, Empty, humanState, Loading, short, Table, Verdict } from "../ui";
import type { DeliveryView, InitiativeSummary } from "../../../../packages/workflow-runtime/summary.ts";
import { CiTimeline } from "./CiTimeline"; // wave2-B1
import { MergePanel } from "./MergePanel"; // wave3-B1

const STEPS: [string, string][] = [["collect", "Gather"], ["verify", "Verify"], ["reconcile", "Reconcile"], ["integrate", "Combine"], ["validate", "Re-check"], ["review", "Review"], ["publish", "Publish"], ["deliver", "Deliver"]];
const STRATEGY: Record<string, string> = { "local-commit": "Local branch", "patch-bundle": "Patch file", "pull-request": "Draft pull request", "findings-report": "Findings report" };
const BATCH: Record<string, string> = { queued: "Waiting", integrating: "Combining", validated: "Checked", published: "Delivered", failed: "Did not finish", conflict: "Conflict", "rolled-back": "Undone" };
const batchLabel = (state: string) => BATCH[state] ?? humanState(state);

type GroupView = NonNullable<DeliveryView["group"]>;

/** Several repositories delivered all-or-nothing: one sentence, one chip per repository, and a plain box when nothing was delivered. */
function DeliveryGroupCard({ group, children }: { group: GroupView; children?: React.ReactNode }) {
  const n = group.batches.length;
  const headline: Record<string, string> = {
    preparing: `Checking the changes in ${n} repositories together before anything is delivered.`,
    publishing: `Delivering to ${n} repositories together.`,
    published: `Delivered to ${n} repositories together.`,
    failed: `Delivery to ${n} repositories together did not go through.`,
    "rolled-back": `Delivery to ${n} repositories together did not go through and was undone.`,
    partial: `Delivery to ${n} repositories together only partly went through.`,
  };
  const tone = group.state === "published" ? "done" : ["failed", "rolled-back", "partial"].includes(group.state) ? "attention" : "neutral";
  const chipTone = (state: string) => state === "published" ? "done" : ["failed", "conflict", "rolled-back"].includes(state) ? "attention" : state === "integrating" ? "live" : "neutral";
  return <div className="stack">
    <Verdict tone={tone}>{headline[group.state] ?? headline.preparing}</Verdict>
    <div className="row gap wrap" aria-label="Repositories in this delivery">
      {group.batches.map(b => <span key={b.id} className="chip">{b.repository} <Badge tone={chipTone(b.state)}>{batchLabel(b.state)}</Badge></span>)}
    </div>
    {(group.state === "failed" || group.state === "rolled-back") && <div className="warnbox" role="alert" style={{ overflowWrap: "anywhere" }}>
      <b>Nothing was delivered.</b> {group.detail}</div>}
    {group.state === "partial" && <div className="errbox" role="alert" style={{ overflowWrap: "anywhere", marginBottom: 0 }}>
      <b>Part of this delivery is still in place.</b> {group.detail}</div>}
    {children}
  </div>;
}

/** The Deliver tab: how verified work is combined, re-checked and handed over. Agents never push; the platform does, after evidence. */
export function Integration({ summary: outer }: { summary: InitiativeSummary }) {
  // one request, one snapshot: the summary, group, batches and deliveries shown here always agree with each other
  const [view, , reload] = useApi<DeliveryView>(`/initiatives/${outer.initiativeId}/delivery`, { poll: 2500 });
  const { busy, run } = useAction();
  // wave1-B5: the GitHub write journal says why Studio stopped, if it did (hooks stay above the loading return)
  const [operations] = useApi<{ head: string; branch: string; state: string; detail?: string; updatedAt: string }[]>(`/github/operations?initiativeId=${encodeURIComponent(outer.initiativeId)}`, { poll: 4000 });
  if (!view) return <Card><Loading /></Card>;
  const { summary, group: currentGroup, batches: ungrouped, deliveries: delivered } = view;
  const mine = currentGroup ? [...currentGroup.batches, ...ungrouped] : ungrouped;
  // one row per repository, with where it goes, the validated commit and the pull request; a batch still waiting to publish
  // shows its prepared destination
  const pendingRows = mine.filter(b => b.pendingDelivery && b.state !== "published").map(b => ({ ...b.pendingDelivery, batchId: b.id, pending: b.state, createdAt: b.createdAt }));
  const batchOf = (d: any) => mine.find(b => b.id === d.batchId);
  const repositoryName = (d: any) => batchOf(d)?.repository ?? "—";
  const validatedHead = (d: any): string | undefined => batchOf(d)?.validatedHead ?? d.ref?.split("@")[1];
  const destination = (d: any) => {
    const branch = d.ref?.split("@")[0];
    if (d.pullRequest) return <><span>{d.pullRequest.owner}/{d.pullRequest.repository}</span><div className="sub mono">{branch} → {d.pullRequest.base}</div></>;
    return branch ? <span className="mono">{branch}</span> : <span className="dim">{d.destinationPath ?? "Patch file"}</span>;
  };
  const blocked = (d: any) => { const head = validatedHead(d); return (operations ?? []).filter(op => op.head === head && op.state === "blocked").at(-1)?.detail; };
  const tone = (state: string) => state === "published" ? "done" : ["failed", "conflict", "rolled-back"].includes(state) ? "attention" : "live";

  return <div className="stack">
    {summary.stage === "done" && summary.delivery && <div className="hero" role="status">
      <h2 style={{ margin: 0 }}>Delivered</h2>
      <p style={{ marginTop: 6 }}>{summary.delivery.detail}{summary.delivery.ref && <> · <span className="mono">{summary.delivery.ref.split("@")[0]}</span></>}</p>
    </div>}
    {summary.published?.length ? <div className="note" role="status" aria-label="Published packages"><b>Published:</b> {summary.published.map(p => <span key={p.name + p.version} className="chip"><span className="mono">{p.name}@{p.version}</span></span>)} <span className="dim">to {[...new Set(summary.published.map(p => p.registry))].join(", ")}</span></div> : null}
    {!mine.length && !currentGroup && summary.stage !== "done" && <Card><Empty>Nothing has been delivered yet. When the steps are reviewed, use “Deliver changes” above.</Empty></Card>}
    {currentGroup && <Card title="Delivering together" extra={<span className="dim">{ago(currentGroup.updatedAt)}</span>}>
      <DeliveryGroupCard group={currentGroup}>
        <Disclosure summary="Step by step, by repository">
          {currentGroup.batches.map(b => <div key={b.id} style={{ marginBottom: 12 }}>
            <p><b>{b.repository}</b> <span className="dim">· {batchLabel(b.state)}</span></p>
            {b.steps.length === 0 && <p className="muted">Nothing has happened here yet.</p>}
            {b.steps.map((s: any, i: number) => <div key={i} style={{ marginBottom: 4 }}><span className={s.ok ? "check-ok" : "check-bad"}>{s.ok ? "✓" : "✗"}</span> <b style={{ display: "inline-block", width: 84 }}>{s.step}</b><span className="muted">{s.detail}</span></div>)}
            <p className="dim mono" style={{ marginTop: 4 }}>{b.id}</p>
          </div>)}
        </Disclosure>
      </DeliveryGroupCard>
    </Card>}
    {ungrouped.map((b, n, list) => {
      const done = Object.fromEntries(b.steps.map((s: any) => [s.step, s]));
      return <Card key={b.id} title={list.length > 1 ? `Delivery ${list.length - n}` : "Bringing the changes together"} extra={<div className="row gap"><Badge tone={tone(b.state)}>{BATCH[b.state] ?? b.state}</Badge><span className="dim">{ago(b.createdAt)}</span>
        {["queued", "failed", "validated"].includes(b.state) && <Btn small busy={busy === "Retry"} onClick={() => run("Retry", () => api(`/delivery/${b.id}/publish`, {}), reload)}>Try again</Btn>}</div>}>
        <div className="layer-flow">{STEPS.map(([id, label], i) => <React.Fragment key={id}>{i > 0 && <span className="arrow">→</span>}<span className={`step ${done[id] ? (done[id].ok ? "ok" : "bad") : ""}`}>{done[id] ? (done[id].ok ? "✓ " : "✗ ") : ""}{label}</span></React.Fragment>)}</div>
        <Disclosure summary="Step by step">
          {b.steps.map((s: any, i: number) => <div key={i} style={{ marginBottom: 4 }}><span className={s.ok ? "check-ok" : "check-bad"}>{s.ok ? "✓" : "✗"}</span> <b style={{ display: "inline-block", width: 84 }}>{s.step}</b><span className="muted">{s.detail}</span></div>)}
          <p className="dim mono" style={{ marginTop: 8 }}>{b.id}</p>
        </Disclosure>
      </Card>;
    })}
    {(delivered.length > 0 || pendingRows.length > 0) && <Card title="Where it went" pad={false}>
      <Table rows={[...delivered, ...pendingRows]} cols={[
        { k: "repository", h: "Repository", r: (d) => <b>{repositoryName(d)}</b> },
        { k: "strategy", h: "How", r: (d) => <>{STRATEGY[d.strategy] ?? d.strategy}{d.strategy === "pull-request" &&
          <div className="sub">{d.pullRequest?.via === "app" ? "GitHub App" : d.pullRequest?.personalGitHub ? `GitHub CLI · ${d.pullRequest.personalGitHub.account}` : "Legacy token delivery"}</div>}</> },
        { k: "destination", h: "Destination", r: (d) => destination(d) },
        { k: "validated", h: "Validated commit", r: (d) => { const head = validatedHead(d); return head ? <span className="mono" title={head}>{short(head, 10)}</span> : <span className="dim">—</span>; } },
        { k: "outcome", h: "Result", r: (d) => { const stopped = blocked(d); return <>{d.pending ? <Badge>{batchLabel(d.pending)}</Badge> : <Badge>{d.outcome}</Badge>}
          {stopped && <div className="warnbox" role="alert" style={{ marginTop: 6, overflowWrap: "anywhere" }}>{stopped}</div>}</>; } },
        { k: "ref", h: "Link", r: (d) => d.pullRequest?.url ? <a href={d.pullRequest.url} target="_blank" rel="noreferrer">Open draft pull request #{d.pullRequest.number}</a>
          : d.artifact ? <a href={`/api/artifacts/${d.artifact.digest.slice(7)}`} target="_blank" rel="noreferrer">{d.strategy === "findings-report" ? "Open findings" : "Open patch"}</a>
          : <span className="dim">{d.destinationPath ?? d.detail}</span> },
        { k: "createdAt", h: "When", r: (d) => ago(d.createdAt) }]} />
    </Card>}
    {/* wave2-B1: each delivered draft's timeline on GitHub: pushed, opened, checks for its current head, reviews */}
    {delivered.some(d => d.strategy === "pull-request") && <CiTimeline initiativeId={outer.initiativeId} />}
    {/* wave3-B1: the ready panel: requirements on GitHub, then Mark ready for review, Merge or Join merge queue for an approver */}
    {delivered.some(d => d.strategy === "pull-request") && <MergePanel initiativeId={outer.initiativeId} />}
  </div>;
}
