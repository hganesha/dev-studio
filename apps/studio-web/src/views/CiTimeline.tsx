import React from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { ago, Badge, Btn, Card, Disclosure, plural, short, Table } from "../ui";
import type { CiTimelineEntry } from "../../../../packages/github-app/ci.ts";
import type { GitHubCheckEntry } from "../../../../packages/contracts/index.ts";

/**
 * wave2-B1 (GitHub Phase 3, Calm Slice 4): what happened to each delivered draft on GitHub, per repository: pushed, draft opened,
 * checks for its current head (with counts and failing names), and reviews. CI for an earlier head is history, shown apart.
 */

const CHECK_WORDS: Record<GitHubCheckEntry["state"], { label: string; tone: string }> = {
  queued: { label: "Queued", tone: "neutral" }, running: { label: "Running", tone: "live" }, waiting: { label: "Waiting for approval", tone: "attention" },
  passed: { label: "Passed", tone: "done" }, failed: { label: "Failed", tone: "attention" }, cancelled: { label: "Cancelled", tone: "neutral" },
  skipped: { label: "Skipped", tone: "neutral" }, neutral: { label: "Neutral", tone: "neutral" }, "timed-out": { label: "Timed out", tone: "attention" },
  "action-required": { label: "Needs action on GitHub", tone: "attention" }, stale: { label: "Stale", tone: "neutral" },
};
const RESULT: Record<CiTimelineEntry["summary"]["state"], { label: string; tone: string }> = {
  failing: { label: "Checks failing", tone: "attention" }, "needs-action": { label: "Waiting on GitHub", tone: "attention" },
  pending: { label: "Checks running", tone: "live" }, passing: { label: "Checks passed", tone: "done" }, none: { label: "No checks yet", tone: "neutral" },
};
const KIND: Record<GitHubCheckEntry["kind"], string> = { "check-run": "Check", "check-suite": "Suite", status: "Status", "workflow-run": "Workflow" };

/** "2 passed, 1 failed (test), 1 waiting (Deploy preview)" */
export function checkCounts(s: CiTimelineEntry["summary"]) {
  const parts = [
    s.passed && `${s.passed} passed`,
    s.failed && `${s.failed} failed (${s.failing.join(", ")})`,
    s.pending && `${s.pending} running`,
    s.waiting && `${s.waiting} waiting (${s.waitingOn.join(", ")})`,
    s.other && `${s.other} skipped or neutral`,
  ].filter(Boolean);
  if (!parts.length) return s.requested.length ? `Requested by ${s.requested.join(", ")}; none started yet` : "No checks reported for this commit yet";
  return parts.join(", ");
}

function reviewWords(r: CiTimelineEntry["summary"]["reviews"]) {
  const parts = [r.approved.length && `approved by ${r.approved.join(", ")}`, r.changesRequested.length && `changes requested by ${r.changesRequested.join(", ")}`,
    r.commented && plural(r.commented, "comment")].filter(Boolean);
  return parts.length ? parts.join(" · ") : "No reviews yet";
}

function Step({ tone, children }: { tone: "ok" | "bad" | "wait" | "none"; children: React.ReactNode }) {
  const mark = tone === "ok" ? "✓" : tone === "bad" ? "✗" : tone === "wait" ? "…" : "·";
  return <li className="row gap" style={{ alignItems: "baseline", marginBottom: 4 }}>
    <span aria-hidden className={tone === "ok" ? "check-ok" : tone === "bad" ? "check-bad" : "dim"} style={{ width: 14, display: "inline-block" }}>{mark}</span>
    <span>{children}</span>
  </li>;
}

function RepositoryTimeline({ entry: e }: { entry: CiTimelineEntry }) {
  const s = e.summary;
  const result = RESULT[s.state];
  const checksTone = !e.tracked || e.note?.startsWith("Not visible") ? "none" : s.state === "failing" ? "bad" : s.state === "passing" ? "ok" : s.state === "none" ? "none" : "wait";
  const seen = [e.seen.webhookAt && `event ${ago(e.seen.webhookAt)}`, e.seen.pollAt && `checked ${ago(e.seen.pollAt)}`].filter(Boolean).join(" · ");
  return <div className="stack" style={{ borderTop: "1px solid var(--line, #e5e5e5)", paddingTop: 10 }} aria-label={`GitHub timeline for ${e.repository}`}>
    <div className="row gap wrap" style={{ justifyContent: "space-between" }}>
      <div><b>{e.repository}</b>{e.number && <> · {e.url ? <a href={e.url} target="_blank" rel="noreferrer">draft #{e.number}</a> : `#${e.number}`}</>}
        {e.pullState !== "open" && <span className="dim"> · {e.pullState === "merged" ? "merged" : "closed"}</span>}</div>
      {e.tracked && !e.note?.startsWith("Not visible") ? <Badge tone={result.tone}>{result.label}</Badge> : <Badge tone="neutral">{e.tracked ? "Not visible" : "Not tracked"}</Badge>}
    </div>
    <ol style={{ listStyle: "none", margin: 0, padding: 0 }}>
      <Step tone="ok">Pushed <span className="mono" title={e.deliveredHead}>{short(e.deliveredHead, 8)}</span> to <span className="mono">{e.branch}</span> <span className="dim">· {ago(e.pushedAt)}</span></Step>
      <Step tone="ok">Draft opened{e.number ? ` as #${e.number}` : ""} against <span className="mono">{e.base}</span> <span className="dim">· {ago(e.openedAt)}</span></Step>
      {e.headMoved && <Step tone="none">The branch moved to <span className="mono" title={e.head}>{short(e.head, 8)}</span> on GitHub. Checks below are for that commit; earlier results are kept as history.</Step>}
      {!e.tracked ? <Step tone="none">{e.note}</Step>
        : e.note?.startsWith("Not visible") ? <Step tone="none">Checks: {e.note.replace(/^Not visible/, "not visible")}</Step>
        : <Step tone={checksTone}>Checks: {checkCounts(s)}{e.note && <div className="dim">{e.note}</div>}</Step>}
      {e.tracked && e.visibility?.reviews && <Step tone={s.reviews.changesRequested.length ? "bad" : s.reviews.approved.length ? "ok" : "none"}>Reviews: {reviewWords(s.reviews)}</Step>}
    </ol>
    {e.requiredChecks && e.requiredChecks.length > 0 && <p className="dim" style={{ margin: 0 }}>Required by <span className="mono">{e.base}</span>'s rules: {e.requiredChecks.join(", ")}</p>}
    {s.checks.length > 0 && <Disclosure summary={`Check details (${s.checks.length})`}>
      <Table rows={s.checks} cols={[
        { k: "name", h: "Check", r: (c: GitHubCheckEntry) => <><b>{c.name}</b><div className="sub">{KIND[c.kind]}{c.producer && c.producer !== "status" ? ` · ${c.producer}` : ""}{c.attempt && c.attempt > 1 ? ` · attempt ${c.attempt}` : ""}</div></> },
        { k: "state", h: "Result", r: (c: GitHubCheckEntry) => <Badge tone={CHECK_WORDS[c.state].tone}>{CHECK_WORDS[c.state].label}</Badge> },
        { k: "excerpt", h: "What it said", r: (c: GitHubCheckEntry) => c.excerpt ? <pre className="code" style={{ margin: 0, whiteSpace: "pre-wrap", maxHeight: 160, overflow: "auto" }}>{c.excerpt}</pre> : <span className="dim">—</span> },
        { k: "url", h: "", r: (c: GitHubCheckEntry) => c.url ? <a href={c.url} target="_blank" rel="noreferrer">Open on GitHub</a> : null }]} />
    </Disclosure>}
    {e.earlier.length > 0 && <Disclosure summary={`Earlier commits on this draft (${e.earlier.length})`}>
      {e.earlier.map(h => <p key={h.sha} style={{ margin: "2px 0" }}><span className="mono">{short(h.sha, 8)}</span> <span className="dim">· {ago(h.at)} ·</span> {h.total ? `${RESULT[h.state].label.toLowerCase()}${h.failing.length ? ` (${h.failing.join(", ")})` : ""}` : "no checks recorded"}</p>)}
    </Disclosure>}
    {e.tracked && seen && <p className="dim" style={{ margin: 0 }}>From GitHub: {seen}</p>}
  </div>;
}

/** The Deliver tab's GitHub card. Hidden when the task delivered no draft pull request. */
export function CiTimeline({ initiativeId }: { initiativeId: string }) {
  const [entries, error, reload] = useApi<CiTimelineEntry[]>(`/initiatives/${initiativeId}/github-ci`, { poll: 5000 });
  const { busy, run } = useAction();
  if (error) return <div className="errbox">{error}</div>;
  if (!entries?.length) return null;
  const canRefresh = entries.some(e => e.tracked && !e.note?.startsWith("Not visible"));
  return <Card title="On GitHub" extra={canRefresh ? <Btn small busy={busy === "Check GitHub"} onClick={() => run("Check GitHub", () => api(`/initiatives/${initiativeId}/github-ci/refresh`, {}), reload)}>Check GitHub now</Btn> : undefined}>
    <div className="stack">{entries.map(e => <RepositoryTimeline key={e.deliveryId} entry={e} />)}</div>
  </Card>;
}

/** What GET /api/github/bindings/:id/detail returns. */
interface BindingDetailView {
  permissions: { name: string; label: string; needs: string; granted: string | null; ok: boolean; for: "delivery" | "ci" }[];
  branch: string; requiredChecks: string[] | null; rulesNote?: string; installation: { state: string; account: string; verifiedAt: string } | null;
}

/** Repository detail: the binding's permissions (what delivery and CI need) and the default branch's required checks. */
export function BindingDetail({ bindingId }: { bindingId: string }) {
  const [detail, error] = useApi<BindingDetailView>(`/github/bindings/${bindingId}/detail`);
  if (error) return <div className="errbox">{error}</div>;
  if (!detail) return <span className="dim">Reading GitHub…</span>;
  const missing = detail.permissions.filter(p => !p.ok);
  return <div className="stack">
    <Table rows={detail.permissions} cols={[
      { k: "label", h: "Permission", r: p => p.label },
      { k: "for", h: "Used for", r: p => p.for === "delivery" ? "Delivery" : "Seeing CI" },
      { k: "needs", h: "Studio needs", r: p => p.needs },
      { k: "granted", h: "Granted", r: p => p.granted ?? <span className="dim">none</span> },
      { k: "ok", h: "", r: p => p.ok ? <Badge tone="done">OK</Badge> : <Badge tone="attention">Missing</Badge> }]} />
    {missing.some(p => p.for === "ci") && !missing.some(p => p.for === "delivery") &&
      <p className="dim" style={{ margin: 0 }}>Delivery works. Grant {missing.map(p => `${p.label} read`).join(", ")} on GitHub to see CI here.</p>}
    <p style={{ margin: 0 }}>Required checks on <span className="mono">{detail.branch}</span>: {detail.requiredChecks === null ? <span className="dim">{detail.rulesNote ?? "unknown"}</span>
      : detail.requiredChecks.length ? detail.requiredChecks.join(", ") : <span className="dim">none reported by GitHub</span>}</p>
  </div>;
}
