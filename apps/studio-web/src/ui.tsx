import React, { useState } from "react";
import { useToasts } from "./hooks";

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

/** True inside a page that already has its own heading (Settings tabs): a nested Page then shows its description but no second heading. */
export const EmbeddedPage = React.createContext(false);

export function Page({ title, subtitle, actions, children }: { title: string; subtitle?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode }) {
  const embedded = React.useContext(EmbeddedPage);
  return (
    <div className="page">
      <header className="page-head">
        <div>{!embedded && <h1>{title}</h1>}{subtitle && <p className={embedded ? "muted embedded-lead" : "muted"}>{subtitle}</p>}</div>
        {actions && <div className="row gap">{actions}</div>}
      </header>
      {children}
    </div>
  );
}

export function Card({ title, extra, children, className, pad = true }: { title?: React.ReactNode; extra?: React.ReactNode; children: React.ReactNode; className?: string; pad?: boolean }) {
  return (
    <section className={cx("card", className)}>
      {(title || extra) && <div className="card-head"><h3>{title}</h3>{extra}</div>}
      <div className={pad ? "card-body" : ""}>{children}</div>
    </section>
  );
}

/** Three tones only: neutral, needs-you, done. Running is neutral with a pulse. */
export type Tone = "neutral" | "attention" | "done";
const STATE: Record<string, { tone: Tone | "live"; label?: string }> = {
  // done
  Succeeded: { tone: "done", label: "Done" }, Delivered: { tone: "done" }, Integrated: { tone: "done" }, published: { tone: "done", label: "Published" },
  ready: { tone: "done", label: "Ready" }, Ready: { tone: "done" }, certified: { tone: "done", label: "Certified" }, active: { tone: "done", label: "Active" },
  compiled: { tone: "done", label: "Compiled" }, Released: { tone: "done", label: "Finished" }, passed: { tone: "done", label: "Passed" }, allow: { tone: "done", label: "Allowed" },
  created: { tone: "done", label: "Created" }, approved: { tone: "done", label: "Approved" },
  // in motion
  Running: { tone: "live" }, Provisioning: { tone: "live", label: "Starting" }, Hydrating: { tone: "live", label: "Preparing" }, integrating: { tone: "live", label: "Integrating" },
  busy: { tone: "live", label: "Busy" }, Verifying: { tone: "live", label: "Checking" }, Checkpointing: { tone: "live", label: "Saving progress" }, Active: { tone: "live", label: "Running" },
  preparing: { tone: "live", label: "Checking" }, publishing: { tone: "live", label: "Delivering" }, queued: { tone: "neutral", label: "Waiting" },
  Requested: { tone: "neutral", label: "Queued" }, IntegrationQueued: { tone: "attention", label: "Ready to integrate" },
  // needs a person
  Failed: { tone: "attention" }, failed: { tone: "attention", label: "Failed" }, blocked: { tone: "attention", label: "Blocked" }, Blocked: { tone: "attention" },
  "rolled-back": { tone: "attention", label: "Undone" }, partial: { tone: "attention", label: "Needs cleanup" }, conflict: { tone: "attention", label: "Conflict" },
  deny: { tone: "attention", label: "Denied" }, offline: { tone: "attention", label: "Offline" }, Interrupted: { tone: "attention" }, draining: { tone: "attention", label: "Draining" },
  AwaitingApproval: { tone: "attention", label: "Waiting for you" }, require_approval: { tone: "attention", label: "Needs approval" }, inferred: { tone: "attention", label: "Needs approval" },
  proposed: { tone: "attention", label: "Proposed" }, deprecated: { tone: "attention", label: "Deprecated" },
  // quiet
  Planned: { tone: "neutral", label: "Not started" }, Cancelled: { tone: "neutral" }, retired: { tone: "neutral", label: "Retired" }, validated: { tone: "neutral", label: "Validated" },
  declared: { tone: "neutral", label: "Declared" }, observed: { tone: "neutral", label: "Observed" },
};
/** Legacy tone names still accepted by call sites; folded into the three real tones. */
const LEGACY: Record<string, Tone | "live"> = { ok: "done", warn: "attention", bad: "attention", info: "neutral", muted: "neutral", run: "live" };
export const humanState = (state: string) => STATE[state]?.label ?? state;
export function Badge({ children, tone }: { children: React.ReactNode; tone?: string }) {
  const raw = typeof children === "string" ? children : undefined;
  const known = raw ? STATE[raw] : undefined;
  const t = (tone ? (LEGACY[tone] ?? tone) : known?.tone) ?? "neutral";
  const cls = t === "live" ? "neutral live" : t;
  const label = known?.label ?? children;
  return <span className={`badge ${cls}`} title={raw && known?.label && known.label !== raw ? raw : undefined}>{label}</span>;
}

export function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: React.ReactNode }) {
  return <div className="stat"><div className="stat-v">{value}</div><div className="stat-l">{label}</div>{hint && <div className="stat-h">{hint}</div>}</div>;
}

export function Btn({ children, onClick, kind = "default", busy, disabled, title, small }: { children: React.ReactNode; onClick?: () => void; kind?: "default" | "primary" | "danger" | "ghost"; busy?: boolean; disabled?: boolean; title?: string; small?: boolean }) {
  return <button title={title} className={cx("btn", kind, small && "sm")} onClick={onClick} disabled={disabled || busy}>{busy ? <span className="spin" /> : null}{children}</button>;
}

export function Empty({ children }: { children: React.ReactNode }) { return <div className="empty">{children}</div>; }
export function ErrorBox({ error }: { error: string | null }) { return error ? <div className="errbox">{error}</div> : null; }
export function Loading() { return <div className="empty"><span className="spin" /> Loading…</div>; }

export function Table({ cols, rows, onRow, empty, active }: { cols: { k: string; h: React.ReactNode; r?: (row: any) => React.ReactNode; w?: string }[]; rows: any[]; onRow?: (row: any) => void; empty?: string; active?: (row: any) => boolean }) {
  if (!rows.length) return <Empty>{empty ?? "Nothing here yet."}</Empty>;
  return (
    <div className="tbl-wrap"><table className="tbl">
      <thead><tr>{cols.map((c) => <th key={c.k} style={{ width: c.w }}>{c.h}</th>)}</tr></thead>
      <tbody>{rows.map((row, i) => <tr key={row.id ?? row.executionId ?? i} className={cx(onRow && "click", active?.(row) && "active")} onClick={() => onRow?.(row)}>{cols.map((c) => <td key={c.k}>{c.r ? c.r(row) : String(row[c.k] ?? "")}</td>)}</tr>)}</tbody>
    </table></div>
  );
}

export function Tabs({ tabs, value, onChange }: { tabs: { id: string; label: React.ReactNode }[]; value: string; onChange: (id: string) => void }) {
  return <div className="tabs">{tabs.map((t) => <button key={t.id} className={cx("tab", value === t.id && "on")} onClick={() => onChange(t.id)}>{t.label}</button>)}</div>;
}

export function Segmented<T extends string>({ options, value, onChange }: { options: { id: T; label: React.ReactNode; hint?: string }[]; value: T; onChange: (v: T) => void }) {
  return <div className="seg">{options.map((o) => <button key={o.id} title={o.hint} className={cx(value === o.id && "on")} onClick={() => onChange(o.id)}>{o.label}</button>)}</div>;
}

export function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: React.ReactNode }) {
  return <label className="field"><span className="field-l">{label}</span>{children}{hint && <span className="field-h">{hint}</span>}</label>;
}

export function Code({ children, max }: { children: string; max?: number }) {
  return <pre className="code" style={{ maxHeight: max }}>{children}</pre>;
}

export function Copy({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); }
    catch { const t = document.createElement("textarea"); t.value = text; document.body.appendChild(t); t.select(); document.execCommand("copy"); t.remove(); }
    setDone(true); setTimeout(() => setDone(false), 1600);
  };
  return <Btn onClick={copy}>{done ? "Copied ✓" : label}</Btn>;
}

export function KV({ items }: { items: [React.ReactNode, React.ReactNode][] }) {
  return <dl className="kv">{items.map(([k, v], i) => <React.Fragment key={i}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}</dl>;
}

export const short = (s?: string, n = 12) => (s ? (s.startsWith("sha256:") ? s.slice(7, 7 + n) : s.length > n + 3 ? s.slice(0, n) + "…" : s) : "—");
export const ago = (iso?: string) => {
  if (!iso) return "—";
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : new Date(iso).toLocaleDateString();
};
export const time = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "");

export function Toasts() {
  const ts = useToasts();
  return <div className="toasts">{ts.map((t) => <div key={t.id} className={`toast ${t.kind}`}>{t.text}</div>)}</div>;
}

export function Bar({ value, max, tone = "info" }: { value: number; max: number; tone?: string }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return <div className="bar"><div className={`bar-f ${tone}`} style={{ width: `${pct}%` }} /></div>;
}

/** Secondary controls tucked behind a button; closes on outside click. */
export function Popover({ label, children, kind, align = "right" }: { label: React.ReactNode; children: React.ReactNode; kind?: "ghost"; align?: "left" | "right" }) {
  const ref = React.useRef<HTMLDetailsElement>(null);
  React.useEffect(() => {
    const close = (e: MouseEvent) => { if (ref.current?.open && !ref.current.contains(e.target as Node)) ref.current.open = false; };
    document.addEventListener("mousedown", close); return () => document.removeEventListener("mousedown", close);
  }, []);
  return <details className="pop" ref={ref}><summary className={cx("btn", kind)}>{label}</summary><div className={cx("pop-panel", align === "left" && "left")}>{children}</div></details>;
}

export const STAGES = [{ id: "plan", label: "Plan" }, { id: "run", label: "Run" }, { id: "review", label: "Review" }, { id: "deliver", label: "Deliver" }] as const;

/** Where a task is, in one word, using the server-derived summary. */
export function StageBadge({ summary: s }: { summary: { stage: string; headline: string; planId?: string; attention: { kind: string }[]; progress: { running: number } } }) {
  const needsYou = s.attention.length > 0;
  const [label, tone] =
    s.stage === "done" && s.attention.some(a => a.kind === "ci-failed") ? ["CI failing", "attention"] // wave2-B1
    : s.stage === "done" && s.attention.some(a => a.kind === "merge-rejected") ? ["Merge refused", "attention"] // wave3-B1
    : s.stage === "done" ? [/cancelled/i.test(s.headline) ? "Cancelled" : "Delivered", /cancelled/i.test(s.headline) ? "neutral" : "done"]
    : s.attention.some(a => a.kind === "partial-rollback") ? ["Needs cleanup", "attention"] // wave2-B5
    : s.attention.some(a => a.kind === "integration-failed") ? ["Delivery failed", "attention"]
    : s.stage === "plan" ? [s.planId ? "Needs your OK" : "Planning", "attention"]
    : s.stage === "review" ? ["Ready to review", "attention"]
    : needsYou ? ["Needs attention", "attention"]
    : s.stage === "deliver" ? ["Delivering", "live"]
    : s.progress.running > 0 ? ["Working", "live"] : ["Waiting", "neutral"];
  return <Badge tone={tone}>{label}</Badge>;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, iframe, [tabindex]:not([tabindex="-1"])';

/**
 * Side panel for one item's detail: a modal dialog named by its heading. Opening it moves focus into it, Tab stays inside it,
 * and Escape, the backdrop or Close shut it and return focus to whatever opened it.
 */
export function Drawer({ title, onClose, children }: { title: React.ReactNode; onClose: () => void; children: React.ReactNode }) {
  const panel = React.useRef<HTMLElement>(null);
  const headingId = React.useId();
  const close = React.useRef(onClose);
  close.current = onClose;
  React.useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); close.current(); return; }
      if (e.key !== "Tab" || !panel.current) return;
      const items = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => el.offsetParent !== null || el === document.activeElement);
      if (!items.length) { e.preventDefault(); return; }
      const [first, last] = [items[0], items[items.length - 1]];
      const at = document.activeElement;
      if (e.shiftKey && (at === first || at === panel.current)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (at === last || !panel.current.contains(at))) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("keydown", key); if (opener?.isConnected) opener.focus(); };
  }, []);
  return <div className="drawer-wrap">
    <div className="drawer-back" onClick={onClose} />
    <aside className="drawer" role="dialog" aria-modal="true" aria-labelledby={headingId} tabIndex={-1} ref={panel}>
      <header className="drawer-head"><h2 id={headingId}>{title}</h2><button className="btn sm ghost" onClick={onClose} aria-label="Close details">Close</button></header>
      <div className="drawer-body">{children}</div>
    </aside>
  </div>;
}

/** Advanced options: closed by default. */
export function Disclosure({ summary, children, open }: { summary: React.ReactNode; children: React.ReactNode; open?: boolean }) {
  return <details className="disclosure" open={open}><summary>{summary}</summary>{children}</details>;
}

const CHECK_LABEL: Record<string, string> = {
  tests_pass: "Tests pass", new_tests_pass: "Tests pass", tests_added: "Tests added", no_secrets_added: "No known secret patterns found", no_new_critical_findings: "No known secret patterns found",
  contracts_untouched: "Contracts untouched", api_contract_conformance: "Contracts untouched", no_scope_violations: "Stayed in scope", build_passes: "Build passes", version_raised: "Version raised",
};
/** Plain-language name for a verification criterion; unknown names pass through. */
export const checkLabel = (name: string) => CHECK_LABEL[name] ?? name;

/** One verification result: ✓ passed, ⚠ passed with a warning, ✗ failed. */
export function CheckMark({ check }: { check: { passed: boolean; level?: string } }) {
  const warn = check.passed && check.level === "warn";
  return <span className={warn ? "check-warn" : check.passed ? "check-ok" : "check-bad"} aria-label={warn ? "warning" : check.passed ? "passed" : "failed"}>{warn ? "⚠" : check.passed ? "✓" : "✗"}</span>;
}

/** "3 VMs", "1 VM". */
export const plural = (n: number, word: string, many = word + "s") => `${n} ${n === 1 ? word : many}`;
/** 248 → "about 4 min"; short durations stay in seconds. */
export const approxDuration = (seconds?: number) => (seconds == null ? "" : seconds < 90 ? `about ${Math.round(seconds)}s` : `about ${Math.round(seconds / 60)} min`);

/** A row of at-a-glance numbers, quieter than a row of stat tiles. */
export function Glance({ items }: { items: { label: React.ReactNode; value: React.ReactNode; title?: string }[] }) {
  return <div className="glance">{items.map((i, n) => <div key={n} title={i.title}><b>{i.value}</b><span>{i.label}</span></div>)}</div>;
}

/** One plain-language sentence that answers the question the page is about. */
export function Verdict({ tone = "done", children }: { tone?: "done" | "attention" | "neutral"; children: React.ReactNode }) {
  return <div className={cx("verdict", tone)} role="status">{children}</div>;
}

/** A text-style button for a table cell, so a row can be opened with the keyboard. */
export function LinkBtn({ children, onClick, title, pressed }: { children: React.ReactNode; onClick: () => void; title?: string; pressed?: boolean }) {
  return <button type="button" className="linkish" title={title} aria-pressed={pressed} onClick={(e) => { e.stopPropagation(); onClick(); }}>{children}</button>;
}
