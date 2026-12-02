import React, { useState } from "react";
import { useToasts } from "./hooks";

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

export function Page({ title, subtitle, actions, children }: { title: string; subtitle?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="page">
      <header className="page-head">
        <div><h1>{title}</h1>{subtitle && <p className="muted">{subtitle}</p>}</div>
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

const TONE: Record<string, string> = {
  Succeeded: "ok", Delivered: "ok", Integrated: "ok", published: "ok", ready: "ok", certified: "ok", active: "ok", compiled: "ok", Released: "ok", passed: "ok", allow: "ok", created: "ok", Ready: "ok",
  Running: "run", Provisioning: "run", Hydrating: "run", integrating: "run", busy: "run", Verifying: "run", IntegrationQueued: "info", Checkpointing: "run", Active: "run", Planned: "muted",
  Failed: "bad", blocked: "bad", deny: "bad", offline: "bad", failed: "bad", Cancelled: "muted", Interrupted: "warn", draining: "warn", proposed: "warn", validated: "info", require_approval: "warn", inferred: "warn",
  declared: "info", observed: "muted", approved: "ok", deprecated: "warn", retired: "muted", AwaitingApproval: "warn", Blocked: "bad",
};
export function Badge({ children, tone }: { children: React.ReactNode; tone?: string }) {
  const t = tone ?? TONE[String(children)] ?? "muted";
  return <span className={`badge ${t}`}>{children}</span>;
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
