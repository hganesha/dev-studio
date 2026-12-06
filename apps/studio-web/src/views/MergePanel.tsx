import React, { useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { ago, Badge, Btn, Card, Disclosure, short } from "../ui";
import type { MergePanelEntry } from "../../../../packages/github-app/merge.ts";
import type { GitHubMergeMethod } from "../../../../packages/contracts/index.ts";

/**
 * wave3-B1 (GitHub Phase 5, Calm Slice 5): the ready panel. One block per delivered pull request: the head an approver is
 * looking at, where it goes, each thing GitHub requires (met or outstanding), and how it would merge. Mark ready for review,
 * Merge and Join merge queue are enabled only for an approver once every requirement is met. Submitted, queued and merged are
 * reported apart, and a head or base that moved says what changed, with Recheck.
 */

interface PanelView { canAct: boolean; note?: string; pullRequests: MergePanelEntry[] }

/** Read by a screen reader, not shown (the ✓ and ✗ beside each requirement are hidden from it). */
const HIDDEN: React.CSSProperties = { position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap" };
const METHOD_WORDS:Record<GitHubMergeMethod, string> = { merge: "Merge commit", squash: "Squash and merge", rebase: "Rebase and merge" };

/** The one sentence at the top of a pull request's block. */
export function mergeHeadline(e: MergePanelEntry): { text: string; tone: string; badge: string } {
  const op = e.merge;
  if (op?.state === "merged" || e.pullState === "merged") return { text: `Merged${op?.mergeCommitSha ? ` as ${short(op.mergeCommitSha, 8)}` : ""}.`, tone: "done", badge: "Merged" };
  if (op?.state === "queued") return { text: `In the merge queue${op.queue?.position ? ` at position ${op.queue.position}` : ""}. GitHub merges it once the merge group's checks pass.`, tone: "live", badge: "Queued" };
  if (op?.state === "requested") return { text: "Sent to GitHub. Studio is waiting to hear whether it merged.", tone: "live", badge: "Submitted" };
  if (!e.supported) return { text: e.note ?? "Studio cannot merge this pull request.", tone: "neutral", badge: "Merge on GitHub" };
  if (e.pullState === "closed") return { text: "It was closed on GitHub without being merged.", tone: "neutral", badge: "Closed" };
  if (!e.facts) return { text: "Studio has not read this pull request's rules, checks and reviews from GitHub yet. Recheck to see whether it can merge.", tone: "neutral", badge: "Not checked yet" };
  if (e.stale?.length) return { text: "GitHub changed since Studio last checked. Recheck before merging.", tone: "attention", badge: "Out of date" };
  const open = e.facts.requirements.filter(r => !r.met).length;
  if (!open) return { text: `Every requirement is met on GitHub. It can ${e.facts.mode === "queue" ? "join the merge queue" : "be merged"}.`, tone: "done", badge: "Ready" };
  return { text: `${open === 1 ? "One requirement is" : `${open} requirements are`} still outstanding on GitHub.`, tone: "attention", badge: "Not ready" };
}

function PullRequestMerge({ entry: e, initiativeId, canAct, reload }: { entry: MergePanelEntry; initiativeId: string; canAct: boolean; reload: () => void }) {
  const { busy, run } = useAction();
  const [method, setMethod] = useState<GitHubMergeMethod | "">("");
  const f = e.facts;
  const chosen = (method && f?.methods.includes(method) ? method : f?.methods[0]) as GitHubMergeMethod | undefined;
  const headline = mergeHeadline(e);
  const inFlight = e.merge && ["requested", "queued", "merged"].includes(e.merge.state);
  const settledElsewhere = !e.supported || e.pullState !== "open" || inFlight; // (or not Studio's to merge)
  const draft = f ? f.requirements.some(r => r.key === "ready-for-review" && !r.met) : e.draft;
  const whyNot = !canAct ? "Only an approver can do this." : !e.supported ? e.note : e.stale?.length ? "Recheck first: GitHub changed." : !f ? "Recheck first." : undefined;
  const mergeBlocked = whyNot ?? (!f!.ready ? "Every requirement must be met first." : !chosen ? "No merge method is allowed." : undefined);
  const readyBlocked = whyNot ?? (!e.permissions.readyForReview ? e.permissions.detail : undefined);
  // every action reloads afterwards, so a refusal shows GitHub's new facts in place
  const act = (label: string, path: string, body: object) => run(label, async () => { try { return await api(`/initiatives/${initiativeId}/merge${path}`, body); } finally { reload(); } });
  const mergeLabel = f?.mode === "queue" ? "Join merge queue" : "Merge";

  return <section className="stack" aria-label={`Merge ${e.repository} #${e.number}`} style={{ borderTop: "1px solid var(--line, #e5e5e5)", paddingTop: 10 }}>
    <div className="row gap wrap" style={{ justifyContent: "space-between" }}>
      <div><b>{e.repository}</b> · {e.url ? <a href={e.url} target="_blank" rel="noreferrer">#{e.number}</a> : `#${e.number}`}{draft && e.pullState === "open" && <span className="dim"> · draft</span>}</div>
      <Badge tone={headline.tone}>{headline.badge}</Badge>
    </div>
    <p style={{ margin: 0 }}>{headline.text}</p>

    {e.stale?.length ? <div className="warnbox" role="alert"><b>What changed:</b> {e.stale.join(" ")}</div> : null}
    {e.unused && !inFlight && <div className="warnbox" role="alert" style={{ overflowWrap: "anywhere" }}>
      <b>{e.unused.state === "stale" ? `The merge ${e.unused.actor} authorized ${ago(e.unused.authorizedAt)} was not sent, because GitHub changed:` : `The merge ${e.unused.actor} authorized ${ago(e.unused.authorizedAt)} was not sent:`}</b>
      <ul style={{ margin: "4px 0 0 18px", padding: 0 }}>{(e.unused.reasons ?? []).map((r, i) => <li key={i}>{r}</li>)}</ul>
      {e.unused.state === "stale" && <div className="dim">The facts below are GitHub's now. Check them and authorize again.</div>}
    </div>}
    {e.merge?.state === "rejected" && <div className="warnbox" role="alert" style={{ overflowWrap: "anywhere" }}><b>Not merged.</b> {e.merge.detail}</div>}
    {e.readyForReview?.state === "rejected" && <div className="warnbox" role="alert" style={{ overflowWrap: "anywhere" }}><b>Not marked ready.</b> {e.readyForReview.detail}</div>}

    {f && <dl className="kv" aria-label="What would merge" style={{ margin: 0 }}>
      <dt>Reviewed head</dt><dd><span className="mono" title={f.headSha}>{short(f.headSha, 10)}</span>
        {e.deliveredHead && e.deliveredHead !== f.headSha && <span className="dim"> · not the commit Studio delivered (<span className="mono">{short(e.deliveredHead, 8)}</span>)</span>}</dd>
      <dt>Target</dt><dd><span className="mono">{f.baseBranch}</span> at <span className="mono" title={f.baseSha}>{short(f.baseSha, 10)}</span></dd>
      <dt>Method</dt><dd>{f.methods.length > 1 && canAct && !settledElsewhere
        ? <select aria-label="Merge method" value={chosen} onChange={ev => setMethod(ev.target.value as GitHubMergeMethod)} style={{ width: 190 }}>
          {f.methods.map(m => <option key={m} value={m}>{METHOD_WORDS[m]}</option>)}</select>
        : chosen ? METHOD_WORDS[chosen] : <span className="dim">none allowed</span>}
        {f.mode === "queue" && <span className="dim"> · through the merge queue, as {f.baseBranch}'s rules require</span>}</dd>
      <dt>Checked</dt><dd>{ago(f.checkedAt)}{f.changed?.length ? <span className="dim"> · {f.changed.join(" ")}</span> : null}</dd>
    </dl>}

    {f && <ul aria-label="Requirements" style={{ listStyle: "none", margin: 0, padding: 0 }}>
      {f.requirements.map(r => <li key={r.key} className="row gap" style={{ alignItems: "baseline", marginBottom: 4 }}>
        <span aria-hidden className={r.met ? "check-ok" : "check-bad"} style={{ width: 14, display: "inline-block" }}>{r.met ? "✓" : "✗"}</span>
        <span>{r.label} <span style={HIDDEN}>{r.met ? "(met)" : "(outstanding)"}</span>{r.detail && <span className="dim"> · {r.detail}</span>}</span>
      </li>)}
    </ul>}
    {!e.permissions.merge && e.permissions.detail && <p className="dim" style={{ margin: 0 }}>{e.permissions.detail}</p>}

    {e.merge?.state === "queued" && e.mergeGroup && <p style={{ margin: 0 }}>Merge-group checks: {e.mergeGroup.state === "passing" ? "passed" : e.mergeGroup.state === "failing" ? `failing (${e.mergeGroup.failing.join(", ")})` : e.mergeGroup.state === "none" ? "not started yet" : "running"}</p>}
    {e.merge?.mergeCommitSha && <p style={{ margin: 0 }}>Merge commit <span className="mono" title={e.merge.mergeCommitSha}>{short(e.merge.mergeCommitSha, 10)}</span>
      {e.postMerge && <span className="dim"> · checks after the merge: {e.postMerge.state === "none" ? "none reported yet" : e.postMerge.state === "failing" ? `failing (${e.postMerge.failing.join(", ")})` : e.postMerge.state}</span>}</p>}

    <div className="row gap wrap">
      {!settledElsewhere && draft && <Btn small busy={busy === "Mark ready for review"} disabled={!!readyBlocked} title={readyBlocked}
        onClick={() => act("Mark ready for review", "/ready-for-review", { deliveryId: e.deliveryId, headSha: f?.headSha ?? e.head })}>Mark ready for review</Btn>}
      {!settledElsewhere && <Btn small kind="primary" busy={busy === mergeLabel} disabled={!!mergeBlocked} title={mergeBlocked}
        onClick={() => f && chosen && act(mergeLabel, "", { deliveryId: e.deliveryId, headSha: f.headSha, baseBranch: f.baseBranch, baseSha: f.baseSha, method: chosen,
          mode: f.mode, policyRevision: f.policyRevision, pullRequestNodeId: f.pullRequestNodeId,
            requirements: f.requirements.map(r => ({ key: r.key, met: r.met, detail: r.detail })) })}>{mergeLabel}</Btn>}
      {e.supported && e.pullState === "open" && <Btn small busy={busy === "Recheck"} onClick={() => act("Recheck", "/recheck", { deliveryId: e.deliveryId })}>Recheck</Btn>}
      {e.url && <a href={e.url} target="_blank" rel="noreferrer">Open on GitHub</a>}
    </div>
    {(e.merge || e.readyForReview) && <Disclosure summary="What Studio sent to GitHub">
      {[e.readyForReview, e.merge].filter(Boolean).map(op => <p key={op!.key} style={{ margin: "2px 0" }}>
        {op!.kind === "merge" ? `${op!.mode === "queue" ? "Join merge queue" : "Merge"} (${op!.method})` : "Mark ready for review"} for <span className="mono">{short(op!.headSha, 8)}</span>
        <span className="dim"> · by {op!.actor} · {ago(op!.createdAt)} · {op!.state}{op!.detail ? ` · ${op!.detail}` : ""}</span></p>)}
    </Disclosure>}
  </section>;
}

/** The Deliver tab's merge card. Hidden when the task delivered no pull request. */
export function MergePanel({ initiativeId }: { initiativeId: string }) {
  const [view, error, reload] = useApi<PanelView>(`/initiatives/${initiativeId}/merge`, { poll: 5000 });
  if (error) return <div className="errbox">{error}</div>;
  if (!view?.pullRequests.length) return null;
  return <Card title="Merge">
    <div className="stack">
      {view.note && <p className="dim" style={{ margin: 0 }}>{view.note}</p>}
      {view.pullRequests.map(e => <PullRequestMerge key={e.deliveryId} entry={e} initiativeId={initiativeId} canAct={view.canAct} reload={reload} />)}
    </div>
  </Card>;
}
