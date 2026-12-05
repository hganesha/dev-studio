import React, { useEffect, useState } from "react";
import { api } from "../api";
import { toast, useAction, useApi, useEventStream } from "../hooks";
import { ago, Badge, Btn, Card, CheckMark, checkLabel, Empty, KV, Loading, Page, short, Table, time } from "../ui";
import { Timeline } from "./timeline";
import type { AgentInteraction, ExecutionEvidence } from "../../../../packages/contracts/index.ts";

const LIVE = ["Requested", "Provisioning", "Hydrating", "Running", "Checkpointing", "Verifying"];
const INTERACTION_EVENTS = new Set(["agent.user_input.requested", "agent.approval.requested", "agent.interaction.resolved"]);

function BuildPreview({ executionId, preview }: { executionId: string; preview: NonNullable<ExecutionEvidence["preview"]> }) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [result, error] = useApi<{ document: string }>(open && preview.artifact ? `/executions/${executionId}/preview` : null);
  return <details className="card build-preview" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>UI preview <span className="dim mono">{preview.path}</span></summary>
    {open && (preview.error || error ? <p className="dim">{preview.error ?? error}</p> : !result ? <Loading /> : <>
      <div className="row build-preview-actions"><Btn small onClick={() => setExpanded(value => !value)}>{expanded ? "Shrink preview" : "Expand preview"}</Btn></div>
      <iframe title="Verified UI preview" sandbox="" referrerPolicy="no-referrer" srcDoc={result.document}
        className={expanded ? "build-preview-frame expanded" : "build-preview-frame"} />
    </>)}
  </details>;
}

function InteractionCard({ request, executionId, canRespond, reload }: {
  request: AgentInteraction; executionId: string; canRespond: boolean; reload: () => void;
}) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const { busy, run } = useAction();
  const submit = (endpoint: string, body: object, label: string) =>
    run(label, () => api(`/executions/${executionId}/interactions/${request.id}/${endpoint}`, body), reload);

  if (request.kind === "approval") {
    return <Card title={request.tool === "command" ? "Command approval" : "File change approval"}>
      {request.reason && <p>{request.reason}</p>}
      {request.command && <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{request.command}</pre>}
      {request.paths?.length ? <ul>{request.paths.map(path => <li className="mono" key={path}>{path}</li>)}</ul> : null}
      {canRespond ? <div className="row gap">
        <Btn kind="primary" disabled={!!busy} busy={busy === "Approve once"}
          onClick={() => submit("approval", { decision: "approve" }, "Approve once")}>Approve once</Btn>
        <Btn kind="danger" disabled={!!busy} busy={busy === "Deny"}
          onClick={() => submit("approval", { decision: "deny" }, "Deny")}>Deny</Btn>
      </div> : <p className="dim">Waiting for an approver.</p>}
    </Card>;
  }

  return <Card title="Codex needs your input">
    <div className="stack">
      {request.questions.map(question => {
        const inputId = `${request.id}-${question.id}`;
        const setAnswer = (value: string) => setAnswers(current => ({ ...current, [question.id]: value }));
        return <div key={question.id} className="stack">
          <label htmlFor={inputId}>{question.question}</label>
          {question.allowOther ? <>
            <input id={inputId} disabled={!canRespond} list={question.options.length ? inputId + "-choices" : undefined}
              maxLength={8000} value={answers[question.id] ?? ""} onChange={event => setAnswer(event.target.value)} />
            {question.options.length > 0 && <datalist id={inputId + "-choices"}>{question.options.map(option =>
              <option key={option.label} value={option.label}>{option.description}</option>)}</datalist>}
          </> : <>
            <select id={inputId} disabled={!canRespond} value={answers[question.id] ?? ""} onChange={event => setAnswer(event.target.value)}>
              <option value="" disabled>Choose an answer</option>
              {question.options.map(option => <option key={option.label} value={option.label}>{option.label}</option>)}
            </select>
            {question.options.find(option => option.label === answers[question.id])?.description}
          </>}
        </div>;
      })}
      {canRespond ? <div><Btn kind="primary" busy={!!busy} disabled={!!busy || request.questions.some(question => !answers[question.id]?.trim())}
        onClick={() => submit("reply", { answers }, "Send reply")}>Send reply</Btn></div> : <span className="dim">Waiting for a reply.</span>}
    </div>
  </Card>;
}

export function Cockpit({ q, go }: { q: Record<string, string>; go: (to: string) => void }) {
  const [execs] = useApi<any[]>("/executions", { poll: 3000 });
  const [exId, setExId] = useState<string | null>(q.ex ?? null);
  useEffect(() => { if (!exId && execs?.length) setExId((execs.find((e) => LIVE.includes(e.state)) ?? execs[0]).executionId); }, [execs, exId]);
  const [detail, , reload] = useApi<any>(exId ? `/executions/${exId}` : null, { poll: 3000 });
  const { events, connected } = useEventStream(exId ? `/api/executions/${exId}/events` : null);
  const interactionEvent = events.filter(event => event.executionId === exId && INTERACTION_EVENTS.has(event.eventType)).at(-1)?.eventId;
  useEffect(() => { if (interactionEvent) void reload(); }, [interactionEvent, reload]);
  const [msg, setMsg] = useState("");
  const [harness, setHarness] = useState("");
  const { busy, run } = useAction();
  const ex = detail?.execution?.executionId === exId ? detail.execution : undefined;
  const live = ex && LIVE.includes(ex.state);
  const canSend = ex && ["Running", "Failed", "Interrupted"].includes(ex.state);
  const send = () => run("Send instruction", () => api<{ delivery: string }>(`/executions/${ex.executionId}/steer`, { instruction: msg.trim() }),
    result => { setMsg(""); reload(); toast(result.delivery === "live" ? "Sent to the running harness" : "Queued for the next attempt", "info"); });

  return (
    <Page title="Agent Cockpit" subtitle="Watch runs, send instructions, and answer questions or approval requests.">
      <div className="grid g-side-l">
        <Card title="Executions" pad={false} extra={<span className="dim">{execs?.filter((e) => LIVE.includes(e.state)).length ?? 0} live</span>}>
          <Table rows={execs ?? []} empty="No executions yet." onRow={(e) => setExId(e.executionId)} active={(e) => e.executionId === exId} cols={[
            { k: "wp", h: "Package", r: (e) => <><b>{e.workPackageId}</b> <span className="dim">#{e.attempt}</span><div className="dim mono" style={{ fontSize: 11 }}>{e.executionId}</div></> },
            { k: "state", h: "State", r: (e) => <><Badge>{e.state}</Badge><div className="dim" style={{ fontSize: 11 }}>{e.harness} · {ago(e.startedAt)}</div></> }]} />
        </Card>
        {!ex ? <Card><Empty>Select an execution.</Empty></Card> : <div className="stack">
          <Card title={<>{ex.workPackageId} · attempt {ex.attempt} <span className="dim mono" style={{ fontWeight: 400 }}>{ex.executionId}</span></>}
            extra={<div className="row gap"><Badge>{ex.state}</Badge><span className="row gap dim" style={{ fontSize: 12 }}><span className={`dot ${connected ? "ok" : ""}`} />{connected ? "streaming" : "offline"}</span></div>}>
            <div className="grid g2">
              <KV items={[["Harness", ex.harness], ["Session", <span className="mono">{ex.sessionId ?? "—"}</span>], ["Started", `${time(ex.startedAt)} (${ago(ex.startedAt)})`], ["Finished", ex.endedAt ? time(ex.endedAt) : "—"], ["Plan", <a href={`#/planning?plan=${ex.planId}`}>{ex.planId}</a>]]} />
              <KV items={[
                ["Environment", detail.environment ? <>{detail.environment.environmentId} <Badge>{detail.environment.state}</Badge> r{detail.environment.revision}</> : "—"],
                ["Runtime", detail.environment?.compiled?.physicalPlan ? `${detail.environment.compiled.physicalPlan.runtime} · ${detail.environment.compiled.physicalPlan.runnerId}` : "—"],
                ["Lease", detail.lease ? <>{detail.lease.status} · fencing token <b>{detail.lease.fencingToken}</b></> : "—"],
                ["Checkpoint", detail.checkpoint ? <>{detail.checkpoint.checkpointId ?? ex.checkpointRef} · {detail.checkpoint.completedRequirements?.length ?? 0} completed · {detail.checkpoint.diffBytes} B portable diff</> : "—"],
                ["Evidence", detail.evidence ? <Badge tone={detail.evidence.acceptanceValidation?.passed ? "ok" : "bad"}>{detail.evidence.acceptanceValidation?.passed ? "verified" : "failed verification"}</Badge> : "—"]]} />
            </div>
            {ex.error && <div className="errbox" style={{ marginTop: 12, marginBottom: 0 }}>{ex.error}</div>}
            <div className="row gap" style={{ marginTop: 14 }}>
              <input aria-label="User instruction" value={msg} onChange={e => setMsg(e.target.value)}
                placeholder="Instruction for the agent" disabled={!canSend} maxLength={8000}
                onKeyDown={e => { if (e.key === "Enter" && msg.trim() && canSend) void send(); }} />
              <Btn disabled={!canSend || !msg.trim()} busy={busy === "Send instruction"} onClick={send}>Send instruction</Btn>
              <Btn kind="danger" disabled={!live} busy={busy === "Cancel"} onClick={() => run("Cancel", () => api(`/executions/${ex.executionId}/cancel`, {}), reload)}>Cancel</Btn>
            </div>
            {ex.queuedSteering?.length ? <div className="dim" role="status" style={{ marginTop: 8 }}>
              {ex.queuedSteering.length} instruction(s) queued for the next attempt.
            </div> : null}
            {!live && ["Failed", "Interrupted"].includes(ex.state) && <div className="row gap" style={{ marginTop: 10 }}>
              <span className="dim">Resume from the portable checkpoint on</span>
              <select value={harness} onChange={(e) => setHarness(e.target.value)} style={{ width: 160 }}><option value="">same/fallback harness</option>{["codex", "claude", "opencode", "pi", "fixture"].map((h) => <option key={h}>{h}</option>)}</select>
              <Btn kind="primary" busy={busy === "Resume"} onClick={() => run("Resume", () => api(`/executions/${ex.executionId}/resume`, { harness: harness || undefined }), (n: any) => setExId(n.executionId))}>Resume</Btn>
            </div>}
          </Card>
          {ex.blocked?.remedy && <Card title="Needs your OK">
            <p style={{ marginBottom: 14 }}>{ex.blocked.remedy.plainText}</p>
            <Btn kind="primary" busy={busy === "Run with trusted local access"} onClick={() => run("Run with trusted local access",
              () => api<{ executionId: string }>(`/packages/${ex.workPackageId}/dispatch`, { planId: ex.planId, network: ex.blocked.remedy.network, runnerId: ex.blocked.remedy.runnerId }),
              next => setExId(next.executionId))}>Run on this machine</Btn>
          </Card>}
          {(detail.interactions as AgentInteraction[] | undefined)?.map(request =>
            <InteractionCard key={request.id} request={request} executionId={ex.executionId} reload={reload}
              canRespond={request.kind === "question" ? detail.interactionPermissions?.reply : detail.interactionPermissions?.approve} />)}
          {ex.state === "Succeeded" && detail.evidence?.preview &&
            <BuildPreview key={ex.executionId} executionId={ex.executionId} preview={detail.evidence.preview} />}
          <div className="grid g-side">
            <Card title="Event stream" extra={<span className="dim">{events.length} events</span>}><Timeline events={events} max={560} /></Card>
            <div className="stack">
              {detail.evidence && <Card title="Independent verification" extra={<a href={`#/changes?ex=${ex.executionId}`} onClick={() => go(`changes?ex=${ex.executionId}`)}>evidence →</a>}>
                {detail.evidence.acceptanceValidation.checks.map((c: any) => <div key={c.name} style={{ marginBottom: 6 }}><CheckMark check={c} /> <b title={c.name}>{checkLabel(c.name)}</b><div className="dim" style={{ fontSize: 12 }}>{c.detail}</div></div>)}
                <p className="dim" style={{ fontSize: 11.5, marginTop: 8 }}>Agent claims never authorise integration — only these platform checks do.</p>
              </Card>}
              {detail.environment?.revisions?.length > 0 && <Card title="Environment revisions">
                {detail.environment.revisions.map((r: any) => <div key={r.revision} style={{ marginBottom: 6 }}><b>r{r.revision}</b> <span className="mono dim">{short(r.digest)}</span><div className="dim" style={{ fontSize: 12 }}>{r.reason}</div></div>)}
              </Card>}
              {detail.changeSet && <Card title="Change set"><KV items={[["Commit", <span className="mono">{short(detail.changeSet.commit, 10)}</span>], ["Files", detail.changeSet.changedFiles.join(", ")], ["Baseline", <span className="mono">{short(detail.changeSet.baseline, 10)}</span>]]} /></Card>}
            </div>
          </div>
        </div>}
      </div>
    </Page>
  );
}
