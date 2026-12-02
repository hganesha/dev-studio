import React, { useEffect, useRef } from "react";
import { time } from "../ui";

export function describe(e: any): string {
  const p = e.payload ?? {};
  if (typeof p.text === "string" && p.text) return (p.tool ? `[${p.tool}] ` : "") + p.text;
  if (p.instruction) return `“${p.instruction}”`;
  if (p.requirement) return `${p.requirement.capability} — ${p.requirement.reason ?? ""}`;
  if (p.outcome) return `outcome: ${p.outcome}`;
  if (p.checks) return `${p.passed ? "passed" : "failed"}: ${p.checks.map((c: any) => `${c.passed ? "✓" : "✗"} ${c.name}`).join(" · ")}`;
  if (p.violations) return p.violations.map((v: any) => v.detail ?? v.name).join("; ");
  const s = JSON.stringify(p);
  return s === "{}" ? "" : s.length > 220 ? s.slice(0, 220) + "…" : s;
}

export function Timeline({ events, follow = true, max }: { events: any[]; follow?: boolean; max?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (follow && ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [events.length, follow]);
  if (!events.length) return <div className="empty">Waiting for events…</div>;
  return (
    <div className="tl" ref={ref} style={{ maxHeight: max }}>
      {events.map((e) => (
        <div className="ev" key={e.eventId}>
          <span className="ev-t">{time(e.timestamp)}</span>
          <span className={`ev-d ${e.eventType.split(".")[0]}`} />
          <div><span className="ev-type">{e.eventType}</span>{e.workPackageId && <span className="dim mono"> · {e.workPackageId}</span>}<div className="ev-body">{describe(e)}</div></div>
        </div>
      ))}
    </div>
  );
}
