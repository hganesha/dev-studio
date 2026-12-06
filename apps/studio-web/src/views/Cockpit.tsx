import React, { useEffect, useState } from "react";
import { tierChoiceWords, tierSourceWords } from "../tierWords";
import { api } from "../api";
import { useAction, useApi, useEventStream } from "../hooks";
import { ago, Badge, Btn, Card, CheckMark, checkLabel, Disclosure, Empty, humanState, KV, Loading, short, time } from "../ui";
import { ActivityFeed, Timeline } from "./timeline";
import { SkillEvidence } from "./SkillEvidence";
import { ToolEvidence } from "./ToolEvidence"; // wave 2 merge: chunk A's tool evidence
import { Steering } from "./Steering"; // wave2-B3
import { ChildSessions, groupChildren } from "./ChildSessions"; // wave3-B4
import type { AgentInteraction, ExecutionEvidence } from "../../../../packages/contracts/index.ts";
import type { AttentionItem, PackageSummary } from "../../../../packages/workflow-runtime/summary.ts";

const LIVE = ["Requested", "Provisioning", "Hydrating", "Running", "Checkpointing", "Verifying"];
const INTERACTION_EVENTS = new Set(["agent.user_input.requested", "agent.approval.requested", "agent.interaction.resolved",
  "agent.interaction.expired"]); // wave3-B4
const HARNESSES = ["codex", "claude", "opencode", "pi", "fixture"];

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

/** wave3-B4: when Studio refuses an unanswered permission request, in words for the approval card. */
export function expiryWords(expiresAt: string, now = Date.now()): string {
  const left = Math.round((Date.parse(expiresAt) - now) / 60_000);
  const when = left < 1 ? "in under a minute" : left < 90 ? `in about ${left} min` : `in about ${Math.round(left / 60)} h`;
  return `Expires at ${time(expiresAt)} (${when}). If no one answers by then, Studio refuses it and the agent carries on without it.`;
}

function InteractionCard({ request, executionId, canRespond, reload }: {
  request: AgentInteraction; executionId: string; canRespond: boolean; reload: () => void;
}) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const { busy, run } = useAction();
  const submit = (endpoint: string, body: object, label: string) =>
    run(label, () => api(`/executions/${executionId}/interactions/${request.id}/${endpoint}`, body), reload);

  if (request.kind === "approval") {
    return <Card title={request.tool === "command" ? "The agent wants to run a command" : "The agent wants to change files"} className="pinned">
      {request.reason && <p>{request.reason}</p>}
      {request.command && <pre className="code" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{request.command}</pre>}
      {request.paths?.length ? <ul>{request.paths.map(path => <li className="mono" key={path}>{path}</li>)}</ul> : null}
      {request.expiresAt && <p className="dim approval-expiry">{expiryWords(request.expiresAt)}</p>}
      {canRespond ? <div className="row gap" style={{ marginTop: 14 }}>
        <Btn kind="primary" disabled={!!busy} busy={busy === "Approve once"}
          onClick={() => submit("approval", { decision: "approve" }, "Approve once")}>Approve once</Btn>
        <Btn kind="danger" disabled={!!busy} busy={busy === "Deny"}
          onClick={() => submit("approval", { decision: "deny" }, "Deny")}>Deny</Btn>
      </div> : <p className="dim">Waiting for an approver.</p>}
    </Card>;
  }

  return <Card title="The agent needs your input" className="pinned">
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

const stateWord = (state: string) => LIVE.includes(state) ? "Running" : state === "Succeeded" ? "Finished" : state === "Failed" ? "Failed" : humanState(state);

/**
 * The event stream's connection, kept apart from the attempt's outcome: a finished attempt is never "live" just because its
 * events are still being read. Small and secondary; the outcome badge next to it says what happened.
 */
export function StreamIndicator({ connected, running }: { connected: boolean; running: boolean }) {
  const text = connected ? (running ? "Updating live" : "Event log loaded") : running ? "Updates paused, reconnecting" : "Event log offline";
  return <span className="conn-indicator dim" data-connected={connected} title={`Event stream ${connected ? "connected" : "not connected"}`}>
    <span className={`dot ${connected ? "ok" : ""}`} aria-hidden />{text}</span>;
}

/** Group attempts by step, newest step first: the latest attempt leads, its retries sit beneath it. */
export function groupAttempts<T extends { workPackageId: string; attempt: number }>(execs: T[]): { step: string; latest: T; earlier: T[] }[] {
  const order: string[] = [];
  const by = new Map<string, T[]>();
  for (const e of execs) { if (!by.has(e.workPackageId)) { by.set(e.workPackageId, []); order.push(e.workPackageId); } by.get(e.workPackageId)!.push(e); }
  return order.map(step => { const tries = [...by.get(step)!].sort((a, b) => b.attempt - a.attempt); return { step, latest: tries[0], earlier: tries.slice(1) }; });
}

/** The Run tab: what is happening now, anything that needs you pinned at the top, technical detail on request. */
export function Cockpit({ planId, packages, attention, q, go, onChanged }: {
  planId?: string; packages: PackageSummary[]; attention: AttentionItem[]; q: Record<string, string>; go: (to: string) => void; onChanged: () => void;
}) {
  const [all] = useApi<any[]>("/executions", { poll: 3000 });
  const execs = (all ?? []).filter(e => e.planId === planId);
  const title = (id: string) => packages.find(p => p.id === id)?.title ?? "";
  const repoOf = (id: string) => packages.find(p => p.id === id)?.repository;
  const pkgState = (id: string) => packages.find(p => p.id === id)?.state;
  const [picked, setPicked] = useState<string | null>(q.ex ?? null);
  useEffect(() => { if (q.ex) setPicked(q.ex); }, [q.ex, q.interaction]); // a new link to a request in the same attempt selects that attempt again
  useEffect(() => { if (q.pkg && !q.ex) { const latest = execs.filter(e => e.workPackageId === q.pkg).sort((a, b) => b.attempt - a.attempt)[0]; if (latest) setPicked(latest.executionId); } }, [q.pkg, execs.length]);
  const waitingOn = attention.find(a => (a.kind === "question" || a.kind === "approval") && a.packageId);
  const fallback = !picked && execs.length
    ? (waitingOn && execs.filter(e => e.workPackageId === waitingOn.packageId && LIVE.includes(e.state))[0]) || execs.find(e => LIVE.includes(e.state)) || execs[0]
    : undefined;
  const exId = picked ?? fallback?.executionId ?? null;
  const [detail, , reload] = useApi<any>(exId ? `/executions/${exId}` : null, { poll: 3000 });
  const { events, connected } = useEventStream(exId ? `/api/executions/${exId}/events` : null);
  const interactionEvent = events.filter(event => event.executionId === exId && INTERACTION_EVENTS.has(event.eventType)).at(-1)?.eventId;
  useEffect(() => { if (interactionEvent) void reload(); }, [interactionEvent, reload]);
  const [harness, setHarness] = useState("");
  const [raw, setRaw] = useState(false);
  const { busy, run } = useAction();
  const ex = detail?.execution?.executionId === exId ? detail.execution : undefined;
  const live = ex && LIVE.includes(ex.state);
  // wave3-B4: subagent events sit under the parent attempt, apart from its own activity
  const attemptEvents = events.filter(event => event.executionId === exId);
  const { own, children } = groupChildren(attemptEvents, !!live);
  const sessionStarted = children.length > 0 || attemptEvents.some(event => event.eventType === "agent.execution.started");
  const changed = () => { void reload(); onChanged(); };
  // a link to one request (from an attention item) brings it into view once its attempt is loaded
  const pending = ex ? detail?.interactions as AgentInteraction[] | undefined : undefined;
  const linked = q.interaction && pending?.some(request => request.id === q.interaction);
  const linkedGone = !!q.interaction && !!pending && !linked && (!q.ex || q.ex === ex?.executionId);
  useEffect(() => {
    if (!linked) return;
    const card = document.getElementById(`interaction-${q.interaction}`);
    card?.scrollIntoView({ block: "center" }); card?.focus({ preventScroll: true });
  }, [linked, q.interaction]);

  // a network block anywhere in the plan is pinned, not only on the execution being viewed
  const latestOf = (pkg: string) => execs.filter(e => e.workPackageId === pkg).sort((a, b) => b.attempt - a.attempt)[0];
  const blocked = packages.filter(p => ["Blocked", "Failed", "Interrupted", "RepairRequired"].includes(p.state)).map(p => latestOf(p.id)).find(e => e?.blocked?.remedy);
  const checks: any[] = detail?.evidence?.acceptanceValidation?.checks ?? [];
  const status = ex ? `${stateWord(ex.state)}${checks.length ? `, ${checks.filter(c => c.passed).length} of ${checks.length} checks passed` : ""}` : "";

  const starting = packages.some(p => ["Provisioning", "Running", "Verifying"].includes(p.state));
  if (planId && !execs.length && starting) return <Card><Empty><span className="spin" /> Starting work…</Empty></Card>;
  if (!planId || (all && !execs.length && !blocked)) return <Card><Empty>Nothing has run yet. Once work starts, you can follow it here.</Empty></Card>;
  return (
    <div className="stack">
      {blocked && <Card title="Needs your OK" className="pinned">
        <p style={{ marginBottom: 14 }}>{blocked.blocked.remedy.plainText}</p>
        <Btn busy={busy === "Run on this machine"} onClick={() => run("Run on this machine",
          () => api<{ executionId: string }>(`/packages/${blocked.workPackageId}/dispatch`, { planId: blocked.planId, network: blocked.blocked.remedy.network, runnerId: blocked.blocked.remedy.runnerId }),
          next => { setPicked(next.executionId); onChanged(); })}>Run on this machine</Btn>
      </Card>}
      {linkedGone && <div className="note" role="status">The request this link pointed to is no longer open: it was answered, or the attempt ended.</div>}
      {(detail?.interactions as AgentInteraction[] | undefined)?.map(request =>
        <div key={request.id} id={`interaction-${request.id}`} tabIndex={-1} className={request.id === q.interaction ? "linked" : undefined}>
          <InteractionCard request={request} executionId={detail.execution.executionId} reload={changed}
            canRespond={request.kind === "question" ? detail.interactionPermissions?.reply : detail.interactionPermissions?.approve} />
        </div>)}

      <div className="grid g-side-l">
        <Card title="Steps" pad={false} extra={<span className="dim">{execs.filter(e => LIVE.includes(e.state)).length} running</span>}>
          <div className="list-rows flush">{groupAttempts(execs).map(({ step, latest: e, earlier }) => (
            <div key={step} className="step-attempts" role="group" aria-label={`${step} ${title(step)}`}>
              <button className={`list-row as-btn ${e.executionId === exId ? "active" : ""}`} aria-current={e.executionId === exId ? "true" : undefined} onClick={() => setPicked(e.executionId)}>
                <span className="grow"><b>{e.workPackageId} {title(e.workPackageId)}</b>{repoOf(e.workPackageId) && <span className="chip repo-chip">{repoOf(e.workPackageId)}</span>}
                  <div className="dim">Attempt {e.attempt} · {e.harness}{e.modelTier ? ` · ${e.modelTier.tier} tier${e.modelTier.source && !["package", "table"].includes(e.modelTier.source) ? ` (${e.modelTier.source} default)` : ""}` : ""} · {ago(e.startedAt)}</div></span>
                <Badge>{e.state}</Badge>
              </button>
              {earlier.length > 0 && <div className="retries" aria-label={`Earlier attempts of ${step}`}>{earlier.map(r => (
                <button key={r.executionId} className={`list-row as-btn retry-row ${r.executionId === exId ? "active" : ""}`} aria-current={r.executionId === exId ? "true" : undefined} onClick={() => setPicked(r.executionId)}>
                  <span className="grow dim">Attempt {r.attempt} · {r.harness} · {ago(r.startedAt)}</span>
                  <Badge>{r.state}</Badge>
                </button>))}
              </div>}
            </div>))}
          </div>
        </Card>

        {!ex ? <Card><Empty>{detail ? "Select a step." : <Loading />}</Empty></Card> : <div className="stack">
          <Card title={<>{ex.workPackageId} {title(ex.workPackageId)}{repoOf(ex.workPackageId) && <span className="chip repo-chip">{repoOf(ex.workPackageId)}</span>}</>} extra={<span className="row gap wrap"><StreamIndicator connected={connected} running={!!live} /><Badge>{ex.state}</Badge></span>}>
            <p className="status-line" role="status">{status}</p>
            {ex.error && <div className="errbox" style={{ marginTop: 12, marginBottom: 0 }}>{ex.error}</div>}
            {/* wave2-B3: only the steering choices this attempt's integration supports */}
            <Steering key={ex.executionId} execution={ex} modes={detail.steeringModes ?? []} changed={changed}>
              <Btn kind="danger" disabled={!live} busy={busy === "Cancel"} onClick={() => run("Cancel", () => api(`/executions/${ex.executionId}/cancel`, {}), changed)}>Cancel</Btn>
            </Steering>
            {!live && ["Failed", "Interrupted"].includes(ex.state) && <div className="row gap wrap" style={{ marginTop: 12 }}>
              <span className="dim">Continue from the saved progress with</span>
              <select aria-label="Agent to continue with" value={harness} onChange={(e) => setHarness(e.target.value)} style={{ width: 170 }}><option value="">the same or a fallback agent</option>{HARNESSES.map((h) => <option key={h}>{h}</option>)}</select>
              <Btn busy={busy === "Resume"} onClick={() => run("Resume", () => api(`/executions/${ex.executionId}/resume`, { harness: harness || undefined }), (n: any) => { setPicked(n.executionId); onChanged(); })}>Continue</Btn>
            </div>}
          </Card>

          <Card title="What the agent did" extra={<Btn small kind="ghost" onClick={() => setRaw(!raw)}>{raw ? "Hide raw events" : "Show raw events"}</Btn>}>
            {raw ? <Timeline events={events} max={460} /> : <ActivityFeed events={own} max={320} />}
          </Card>
          {sessionStarted && <ChildSessions sessions={children} />}

          {checks.length > 0 && <Card title="Independent checks">
            <div className="stack" style={{ gap: 8 }}>{checks.map((c: any) => <div key={c.name}><CheckMark check={c} /> <b>{checkLabel(c.name)}</b><div className="dim">{c.detail}</div></div>)}</div>
            <p className="dim" style={{ marginTop: 10 }}>The agent's own claims never decide anything. Only these platform checks do.</p>
          </Card>}
          <ToolEvidence attempt={ex} />
          <SkillEvidence evidence={ex.skillEvidence} />
          {ex.state === "Succeeded" && detail.evidence?.preview && <BuildPreview key={ex.executionId} executionId={ex.executionId} preview={detail.evidence.preview} />}

          <Card><Disclosure summary="Technical details">
            <div className="grid g2">
              <KV items={[["Execution", <span className="mono">{ex.executionId}</span>], ["Agent", ex.harness], ["Session", <span className="mono">{[ex.sessionId, ex.integration?.id].filter(Boolean).join(" · ") || "—"}</span>], ["Started", `${time(ex.startedAt)} (${ago(ex.startedAt)})`], ["Finished", ex.endedAt ? time(ex.endedAt) : "—"], ["Plan", <span className="mono">{ex.planId}</span>]]} />
              <KV items={[
                ["Environment", detail.environment ? <>{detail.environment.environmentId} <Badge>{detail.environment.state}</Badge> r{detail.environment.revision}</> : "—"],
                ["Runtime", detail.environment?.compiled?.physicalPlan ? `${detail.environment.compiled.physicalPlan.runtime} · ${detail.environment.compiled.physicalPlan.runnerId} · ${detail.environment.compiled.graph.platform.os}/${detail.environment.compiled.graph.platform.architecture}${ex.placement?.environmentId ? ` · environment ${ex.placement.environmentId}` : ""}` : "—"],
                // wave2-B3: which scope chose the integration setting
                ["Integration", ex.integration ? <>{ex.integration.id}<div className="dim">{ex.integration.reason}{ex.integrationSetting ? ` · setting from ${ex.integrationSetting.source === "seed" ? "the shipped default" : `the ${ex.integrationSetting.source}${ex.integrationSetting.sourceId && ex.integrationSetting.source !== "installation" ? ` ${ex.integrationSetting.sourceId}` : ""}`}` : ""}</div></> : "—"],
                ["Model tier", ex.modelTier ? <>{tierChoiceWords(ex.modelTier)}<div className="dim">from {tierSourceWords(ex.modelTier)}{ex.modelTier.ignored ? ` · ${ex.modelTier.ignored}` : ""}</div></> : "—"],
                ["Lease", detail.lease ? <>{detail.lease.status} · fencing token <b>{detail.lease.fencingToken}</b></> : "—"],
                ["Checkpoint", detail.checkpoint ? <>{detail.checkpoint.checkpointId ?? ex.checkpointRef} · {detail.checkpoint.completedRequirements?.length ?? 0} completed · {detail.checkpoint.diffBytes} B portable diff</> : "—"]]} />
            </div>
            {detail.environment?.revisions?.length > 0 && <><h4>Environment revisions</h4>
              {detail.environment.revisions.map((r: any) => <div key={r.revision} style={{ marginBottom: 6 }}><b>r{r.revision}</b> <span className="mono dim">{short(r.digest)}</span><div className="dim">{r.reason}</div></div>)}</>}
            {detail.changeSet && <><h4>Change set</h4><KV items={[["Commit", <span className="mono">{short(detail.changeSet.commit, 10)}</span>], ["Files", detail.changeSet.changedFiles.join(", ")], ["Baseline", <span className="mono">{short(detail.changeSet.baseline, 10)}</span>]]} /></>}
          </Disclosure></Card>
        </div>}
      </div>
    </div>
  );
}
