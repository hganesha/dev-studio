import React, { useEffect, useRef } from "react";
import { checkLabel, time } from "../ui";
import { eventLabel } from "../eventLabels";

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

/** The full event stream (every event and its details), for people who want everything. */
export function Timeline({ events, follow = true, max }: { events: any[]; follow?: boolean; max?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (follow && ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [events.length, follow]);
  if (!events.length) return <div className="empty">Waiting for events…</div>;
  return (
    <div className="tl" ref={ref} style={{ maxHeight: max }}>
      {events.map((e) => (
        <div className="ev" key={e.eventId}>
          <span className="ev-t">{time(e.timestamp)}</span>
          <span className={`ev-d ${String(e.eventType ?? "").split(".")[0]}`} />
          <div><span className="ev-type" title={e.eventType}>{eventLabel(e.eventType)}</span>{e.workPackageId && <span className="dim mono"> · {e.workPackageId}</span>}<div className="ev-body">{describe(e)}</div></div>
        </div>
      ))}
    </div>
  );
}

export interface Activity { id: string; at: string; text: string; tone?: "attention" | "done" }
const clip = (s: string, n = 140) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** One event as a short sentence for the default activity feed, or null when it is only useful in the raw stream. */
export function plainEvent(e: any): Activity | null {
  const p = e.payload ?? {};
  const row = (text: string, tone?: Activity["tone"]): Activity => ({ id: e.eventId, at: e.timestamp, text, tone });
  switch (e.eventType) {
    case "agent.execution.started": return row(`Agent started working${p.attempt > 1 ? ` (attempt ${p.attempt})` : ""}${p.tier
      ? ` · ${p.escalated ? "one tier up, " : ""}${p.tier} tier, ${p.tierIgnored ? "own default model" : `model ${p.model ?? "default"}${p.effort ? `, effort ${p.effort}` : ""}`}` : ""}`);
    case "environment.provisioned": return row("Prepared a workspace");
    case "environment.revised": return row("Added a tool the agent asked for");
    case "environment.expansion.denied": case "environment.expansion.failed": return row("A requested tool could not be added", "attention");
    case "agent.message":
      if (p.kind === "session.started" || !p.text) return null;
      if (/agent assertion/.test(p.text)) return row("Agent says it is finished; the checks decide");
      return row(clip(p.text), p.level === "error" ? "attention" : undefined);
    case "agent.tool.started": {
      const what = clip(String(p.text ?? ""), 90);
      return row(p.tool === "edit" ? `Editing ${what}` : p.tool === "shell" ? `Running ${what}` : p.tool === "read" ? `Reading ${what}` : `Using ${p.tool ?? "a tool"}`);
    }
    case "agent.steering.submitted": return row(`You said: “${clip(String(p.instruction ?? ""), 100)}”`);
    case "agent.approval.requested": return row(`Asked your permission${p.reason ? `: ${clip(String(p.reason), 100)}` : ""}`, "attention");
    case "agent.user_input.requested": return row("Asked you a question", "attention");
    case "agent.interaction.resolved": case "agent.interaction.responded": return row("You answered");
    case "agent.interaction.expired": return row("No one answered a permission request in time, so it was refused", "attention"); // wave3-B4
    case "policy.network.consent": return row("You allowed network access for this task");
    case "change.scope.violation": return row("Changed files outside its allowed area", "attention");
    case "agent.execution.interrupted": return row("Interrupted", "attention");
    case "verification.completed": {
      const checks: any[] = p.checks ?? [];
      const bad = checks.filter((c) => !c.passed);
      return bad.length ? row(`Checks failed: ${bad.map((c) => checkLabel(c.name)).join(", ")}`, "attention") : row(`All ${checks.length} checks passed`, "done");
    }
    case "agent.execution.completed": return p.outcome === "succeeded" ? row("Finished", "done") : row(`Stopped (${p.outcome ?? "failed"})`, "attention");
    default: return null;
  }
}

/** Short plain-language activity feed derived from events. */
export function ActivityFeed({ events, max }: { events: any[]; max?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  // wave3-B4: a request Studio refused at its expiry was not answered by a person, so its close is not "You answered"
  const expired = new Set(events.filter(e => e.eventType === "agent.interaction.expired").map(e => e.payload?.id));
  const items = events.filter(e => !(e.eventType === "agent.interaction.resolved" && expired.has(e.payload?.id)))
    .map(plainEvent).filter((x): x is Activity => !!x);
  useEffect(() => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [items.length]);
  if (!items.length) return <div className="empty">Nothing yet. Updates appear here as the agent works.</div>;
  return <div className="feed" ref={ref} style={{ maxHeight: max }}>
    {items.map((a) => <div className={`feed-row ${a.tone ?? ""}`} key={a.id}><span className="feed-t">{time(a.at)}</span><span>{a.text}</span></div>)}
  </div>;
}
