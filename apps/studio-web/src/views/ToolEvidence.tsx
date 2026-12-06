import React from "react";
import { Badge, Card, Disclosure, short, time } from "../ui";
import type { ExecutionAttempt, WorkPackage } from "../../../../packages/contracts/index.ts";
import { bytesWords, callsWords, isToolReason, OUTCOME_WORDS, RELAY_WORDS, TOOL_INTEGRATIONS, toolReasonWords } from "../toolWords";

/**
 * An attempt's Studio tools in Run and Review (wave 2, B5.3, at the chunk A merge): the manifest it was given, where the
 * Studio server was attached and whether its probe passed, and the outcome of each call. When required tools stopped the
 * attempt before its first turn, it says why and what to do. Renders nothing for attempts without tools, which is every
 * attempt of a plan that grants none.
 */
export function ToolEvidence({ attempt, card = true }: { attempt?: Pick<ExecutionAttempt, "tools" | "blocked" | "error">; card?: boolean }) {
  const tools = attempt?.tools;
  const reasons = (attempt?.blocked?.reasons ?? []).filter(isToolReason);
  const attached = tools?.attached ?? [], invocations = tools?.invocations ?? [];
  if (!tools || !attached.length && !invocations.length && !reasons.length) return null;
  const summary = reasons.length ? "Stopped before the first turn" : attached.length ? `Attached · ${callsWords(invocations)}` : callsWords(invocations);
  const body = <div className="stack" style={{ gap: 8 }}>
    {reasons.map(r => <div key={r} role="note">
      <Badge tone="attention">Blocked</Badge> <span>{r}.</span>
      <div className="muted">{toolReasonWords(r)}</div>
    </div>)}
    <Disclosure summary={`Tools: ${summary}`}>
      <div className="stack" style={{ gap: 10 }}>
        <div className="dim">Manifest <span className="mono" title={tools.manifestDigest}>{short(tools.manifestDigest, 12)}</span>, fixed for this attempt from the approved plan.</div>
        {attached.length ? <div>{attached.map((a, i) => <div key={i}>
          <span className="mono">{a.server}</span> over {a.transport}{a.relay ? `, ${RELAY_WORDS[a.relay]}` : ""} · <Badge tone={a.probe.ok ? "done" : "attention"}>{a.probe.ok ? "Probe passed" : "Probe failed"}</Badge>{" "}
          <span className="dim">{a.probe.detail} · {time(a.probe.at)}</span>
        </div>)}</div> : <div className="dim">No Studio tool server was attached.</div>}
        {invocations.length > 0 && <div className="tbl-wrap"><table className="tbl" aria-label="Tool calls">
          <thead><tr><th>Tool</th><th>Outcome</th><th>Time</th><th>Size</th></tr></thead>
          <tbody>{invocations.map(call => <tr key={call.id}>
            <td><span className="mono">{call.tool}{call.version ? `@${call.version}` : ""}</span></td>
            <td><Badge tone={OUTCOME_WORDS[call.outcome].tone}>{OUTCOME_WORDS[call.outcome].label}</Badge>{call.reason && <div className="dim">{call.reason}</div>}</td>
            <td className="dim">{time(call.at)} · {call.durationMs} ms</td>
            <td className="dim">{bytesWords(call.inputBytes)} in · {bytesWords(call.outputBytes)} out</td>
          </tr>)}</tbody>
        </table></div>}
        <p className="dim">Studio records only that a call happened, what it returned and how big it was. It never records the arguments, the output, or the channel's credentials.</p>
      </div>
    </Disclosure>
  </div>;
  return card ? <Card title="Tools">{body}</Card> : <section><h4>Tools</h4>{body}</section>;
}

/**
 * The Studio tools a step grants, in the Plan drawer: each tool with its version and whether the step needs it. A required
 * tool stops the step before its first turn wherever Studio cannot relay it.
 */
export function StepTools({ wp }: { wp: WorkPackage }) {
  const grants = wp.spec.toolGrants ?? [];
  if (!grants.length) return null;
  const required = grants.filter(g => g.required !== false), optional = grants.filter(g => g.required === false);
  const row = (g: typeof grants[number]) => <div key={g.id}>
    <span className="mono">{g.id}@{g.version}</span>{g.schemaDigest && <span className="dim mono" title={g.schemaDigest}> {short(g.schemaDigest, 10)}</span>}
  </div>;
  return <section aria-label="Studio tools"><h4 style={{ marginTop: 0 }}>Studio tools</h4>
    {required.length > 0 && <div><b>Required</b>{required.map(row)}</div>}
    {optional.length > 0 && <div style={{ marginTop: 6 }}><b>Optional</b>{optional.map(row)}</div>}
    <p className="dim">The agent can read these through Studio while it works. {required.length
      ? `A required tool needs one of these agents: ${TOOL_INTEGRATIONS.join(", ")}. With any other, or a runner too old to relay tools, the step stops before its first turn and says why.`
      : "An optional tool is left out where Studio cannot relay it, and the step runs without it."}</p>
  </section>;
}
