import React, { useState } from "react";
import { api } from "../api";
import { toast, useAction } from "../hooks";
import { ago, Btn } from "../ui";
import type { ExecutionAttempt, SteeringMode } from "../../../../packages/contracts/index.ts";

/** wave2-B3: the steering choices, in the words the run view uses. */
export const STEERING_WORDS: Record<SteeringMode, { label: string; hint: string; done: string }> = {
  now: { label: "Send now", hint: "The agent reads it during the turn it is working on.", done: "Sent to the running agent" },
  "next-turn": { label: "Queue for the next turn", hint: "Sent in the same session when the agent finishes its current turn.", done: "Queued for the agent's next turn" },
  interrupt: { label: "Interrupt and steer", hint: "Stops the current turn, keeps the work so far, and sends this instead.", done: "Interrupted the turn and sent the instruction" },
  "next-attempt": { label: "Queue for the next attempt", hint: "The next attempt's brief will include it.", done: "Queued for the next attempt" },
};

/**
 * Tell the running agent something, offering only the choices its integration supports (from the server's
 * `steeringModes`). Each choice is recorded on the attempt with who made it, listed below the field.
 */
export function Steering({ execution, modes, changed, children }: {
  execution: Pick<ExecutionAttempt, "executionId" | "integration" | "harness" | "queuedSteering" | "steeringChoices">;
  modes: SteeringMode[]; changed: () => void; children?: React.ReactNode;
}) {
  const [msg, setMsg] = useState("");
  const { busy, run } = useAction();
  const send = (mode: SteeringMode) => run(STEERING_WORDS[mode].label, () =>
    api<{ delivery: string; mode: SteeringMode }>(`/executions/${execution.executionId}/steer`, { instruction: msg.trim(), mode }),
    result => { setMsg(""); changed(); toast(result.delivery === "live" ? STEERING_WORDS[result.mode ?? mode].done : "Queued for the next attempt", "info"); });
  const canSend = modes.length > 0;
  const choices = execution.steeringChoices ?? [];
  const through = execution.integration?.id ?? execution.harness;
  return <div className="stack" style={{ gap: 8, marginTop: 16 }}>
    <div className="row gap wrap">
      <input aria-label="Tell the agent something" value={msg} onChange={e => setMsg(e.target.value)} style={{ flex: "1 1 220px" }}
        placeholder="Tell the agent something…" disabled={!canSend} maxLength={8000}
        onKeyDown={e => { if (e.key === "Enter" && msg.trim() && canSend && !busy) void send(modes[0]); }} />
      <span className="row gap wrap" role="group" aria-label="How to send it">
        {(canSend ? modes : ["now" as const]).map(mode => <Btn key={mode} disabled={!canSend || !msg.trim() || !!busy} busy={busy === STEERING_WORDS[mode].label}
          title={STEERING_WORDS[mode].hint} onClick={() => void send(mode)}>{canSend ? STEERING_WORDS[mode].label : "Send"}</Btn>)}
      </span>
      {children}
    </div>
    {canSend && <div className="dim">{modes.length > 1
      ? `${through} can take an instruction between turns, or stop its current turn for it.`
      : modes[0] === "next-attempt" ? `${through} cannot take instructions while it runs. ${STEERING_WORDS["next-attempt"].hint}` : STEERING_WORDS[modes[0]].hint}</div>}
    {execution.queuedSteering?.length ? <div className="dim" role="status">{execution.queuedSteering.length} instruction(s) queued for the next attempt.</div> : null}
    {choices.length > 0 && <ul className="steering-log dim" aria-label="Instructions given" style={{ margin: 0, paddingLeft: 18 }}>
      {choices.slice(-5).map((c, i) => <li key={`${c.at}-${i}`}>“{c.instruction.length > 80 ? c.instruction.slice(0, 79) + "…" : c.instruction}” · {STEERING_WORDS[c.mode]?.label ?? c.mode} · by {c.by} · {ago(c.at)}</li>)}
    </ul>}
  </div>;
}
