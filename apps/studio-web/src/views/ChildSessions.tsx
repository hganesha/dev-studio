import React from "react";
import { Badge, Card, plural, time } from "../ui";
import { describe, plainEvent } from "./timeline";

/**
 * wave3-B4 (Calm Slice 3): a harness's own subagents, grouped under the parent attempt. The ledger carries chunk A's
 * `AgentEvent.child` on each event a subagent produced (`payload.child`); events without it are the parent's own.
 * Nothing here invents a tree: an attempt whose harness reported no child events says so.
 */
export interface ChildRef { id: string; label?: string; parentToolCallId?: string }
export type ChildState = "working" | "done" | "failed" | "stopped";
export interface ChildSession { id: string; label: string; parentToolCallId?: string; state: ChildState; events: any[] }

const childOf = (e: any): ChildRef | undefined => {
  const c = e?.payload?.child;
  return c && typeof c.id === "string" && c.id ? c : undefined;
};

/**
 * Splits an attempt's events into its own and each subagent's, children in the order they first appeared and each child's
 * events in order. A child's state comes from its own events: an error marks it failed, a final `completed` event done, and
 * a bridge's reported lifecycle (`data.subagent.state`) completed, failed or cancelled;
 * otherwise it is working while the attempt runs and stopped once the attempt has ended.
 */
export function groupChildren(events: any[], live: boolean): { own: any[]; children: ChildSession[] } {
  const own: any[] = [];
  const by = new Map<string, ChildSession>();
  for (const e of events) {
    const c = childOf(e);
    if (!c) { own.push(e); continue; }
    let session = by.get(c.id);
    if (!session) by.set(c.id, session = { id: c.id, label: c.id, state: "working", events: [] });
    if (c.label?.trim()) session.label = c.label.trim();
    if (c.parentToolCallId && !session.parentToolCallId) session.parentToolCallId = c.parentToolCallId;
    session.events.push(e);
  }
  for (const session of by.values()) {
    // wave3 merge: ACP bridges (chunk A) report a subagent's lifecycle in `data.subagent.state`; the latest report wins
    const reported = [...session.events].reverse().map(e => e.payload?.data?.subagent?.state).find(st => st && typeof st.state === "string");
    const stopped = reported?.state === "idle" ? String(reported.stopReason ?? "") : undefined;
    const failed = session.events.some(e => e.payload?.level === "error") || stopped === "failed";
    const done = session.events.at(-1)?.payload?.kind === "completed" || stopped === "completed";
    session.state = failed ? "failed" : done ? "done" : stopped === "cancelled" ? "stopped" : live ? "working" : "stopped";
  }
  return { own, children: [...by.values()] };
}

const STATE_WORDS: Record<ChildState, [string, string]> = {
  working: ["Working", "live"], done: ["Done", "done"], failed: ["Failed", "attention"], stopped: ["Stopped with the attempt", "neutral"],
};
export const NO_CHILDREN = "This agent does not report its subagents.";

/** The subagent tree for one attempt: label, state and the subagent's own events, or a plain line when none were reported. */
export function ChildSessions({ sessions, card = true }: { sessions: ChildSession[]; card?: boolean }) {
  const body = !sessions.length ? <p className="dim child-none">{NO_CHILDREN}</p> :
    <ul className="child-tree" aria-label="Subagents">{sessions.map(session => {
      const [word, tone] = STATE_WORDS[session.state];
      return <li key={session.id} className="child-session" aria-label={`Subagent ${session.label}`}>
        <details open={session.state !== "done"}>
          <summary><b>{session.label}</b><Badge tone={tone}>{word}</Badge><span className="dim">{plural(session.events.length, "event")}</span></summary>
          <div className="feed">{session.events.map(e => {
            const text = plainEvent(e)?.text ?? describe(e);
            return text ? <div className="feed-row" key={e.eventId}><span className="feed-t">{time(e.timestamp)}</span><span>{text}</span></div> : null;
          })}</div>
        </details>
      </li>;
    })}</ul>;
  if (!card) return <div className="child-sessions">{sessions.length > 0 && <h4>Subagents</h4>}{body}</div>;
  return <Card title="Subagents" extra={sessions.length ? <span className="dim">{plural(sessions.length, "subagent")}</span> : undefined}>{body}</Card>;
}
