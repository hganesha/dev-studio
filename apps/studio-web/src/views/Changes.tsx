import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useApi } from "../hooks";
import { Badge, Card, CheckMark, checkLabel, Disclosure, Empty, KV, Loading, plural, Verdict } from "../ui";
import { provenanceRows } from "../provenance";
import type { PackageSummary } from "../../../../packages/workflow-runtime/summary.ts";
import type { ExecutionAttempt, ExecutionEvidence } from "../../../../packages/contracts/index.ts";
import { SkillEvidence } from "./SkillEvidence";
import { ToolEvidence } from "./ToolEvidence"; // wave 2 merge: chunk A's tool evidence
import { ChildSessions, groupChildren } from "./ChildSessions"; // wave3-B4

const hexOf = (ref?: string) => (ref ? ref.replace(/^artifact:\/\/sha256\//, "").replace(/^sha256:/, "") : "");

function Diff({ text }: { text: string }) {
  return <pre className="code" style={{ maxHeight: 520 }}>{text.split("\n").map((l, i) => {
    const c = l.startsWith("+++") || l.startsWith("---") ? "diff-meta" : l.startsWith("+") ? "diff-add" : l.startsWith("-") ? "diff-del" : l.startsWith("@@") ? "diff-hunk" : l.startsWith("diff ") ? "diff-file" : undefined;
    return <div key={i} className={c}>{l || " "}</div>;
  })}</pre>;
}

/** The task brief the agent received, as TASK.md had it, and the prompt revisions that produced it. Loaded when opened. */
function BriefEvidence({ brief }: { brief: { ref: string; promptRefs: { id: string; revision: number; digest: string }[]; variant?: string } }) {
  const [text, setText] = useState<string | null>(null);
  const load = (e: React.SyntheticEvent<HTMLDetailsElement>) => {
    if (e.currentTarget.open && text === null) api<string>(`/artifacts/${hexOf(brief.ref)}`).then(t => setText(typeof t === "string" ? t : JSON.stringify(t, null, 2)), () => setText("(brief unavailable)"));
  };
  const used = brief.promptRefs.find(r => r.id === "dispatch.task-brief");
  return <details className="disclosure" onToggle={load}><summary>Task brief the agent received{used ? ` (brief ${used.revision ? `revision ${used.revision}` : "default"}${brief.variant ? `, variant “${brief.variant}”` : ""})` : ""}</summary>
    <div className="row gap wrap">{brief.promptRefs.map(r => <span key={r.id} className="chip" title={r.digest}>{r.id} · {r.revision ? `revision ${r.revision}` : "default"}</span>)}</div>
    {text === null ? <Empty>Loading the brief…</Empty> : <pre className="code" style={{ maxHeight: 360 }}>{text}</pre>}
  </details>;
}

/** One disclosure for what went into the attempt and where it came from. Gaps say "Not recorded" rather than disappearing. */
function Provenance({ attempt, environment, ev }: { attempt?: ExecutionAttempt; environment?: any; ev: ExecutionEvidence }) {
  const rows = provenanceRows(attempt, ev, environment);
  const gaps = rows.filter(([, value]) => value === undefined).map(([label]) => label);
  return <Disclosure summary={<>Execution inputs and provenance{gaps.length ? <span className="dim"> · {plural(gaps.length, "gap")}</span> : null}</>}>
    {gaps.length > 0 && <div className="note" style={{ marginBottom: 10 }}><b>Not recorded for this attempt:</b> {gaps.join(", ")}. Treat these as unknown, not as defaults.</div>}
    <KV items={rows.map(([label, value]) => [label, value === undefined ? <span className="dim">Not recorded</span> : <span className={/commit|Environment|Image|Context/.test(label) ? "mono" : undefined}>{value}</span>])} />
    {ev.brief && <BriefEvidence brief={ev.brief} />}
    <h4>Evidence bundle (raw)</h4>
    <pre className="code" style={{ maxHeight: 320 }}>{JSON.stringify(ev, null, 2)}</pre>
  </Disclosure>;
}

/** One step's change: the checks that decide whether it can ship, then the files and diff. */
function StepChange({ exec, title, repository, startOpen }: { exec: any; title: string; repository?: string; startOpen: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const [d] = useApi<any>(open ? `/executions/${exec.executionId}` : null);
  const [diff, setDiff] = useState("");
  useEffect(() => { setDiff(""); const ref = d?.changeSet?.diffRef; if (ref) api<string>(`/artifacts/${hexOf(ref)}`).then((t) => setDiff(typeof t === "string" ? t : JSON.stringify(t, null, 2))).catch(() => setDiff("(diff unavailable)")); }, [d?.changeSet?.diffRef]);
  const ev = d?.evidence;
  // passing per-file scope checks are noise; a failing one is shown with the other checks
  const scopeChecks: any[] = ev?.scopeValidation.checks ?? [];
  const scopeBad = scopeChecks.filter((c) => !c.passed);
  const checks: any[] = ev ? [...ev.acceptanceValidation.checks, ...scopeBad] : [];
  const files: string[] = d?.changeSet?.changedFiles ?? [];
  const failed = checks.filter(c => !c.passed).length;
  return <details className="card step-change" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>
      <b>{exec.workPackageId} {title}</b>{repository && <span className="chip repo-chip">{repository}</span>}
      <span className="dim"> · attempt {exec.attempt}</span>
      <span className="grow" />
      {d && <span className="muted">{files.length ? `${files.length} file${files.length > 1 ? "s" : ""} changed` : "No code changes"}</span>}
      {ev && <Badge tone={failed ? "attention" : "done"}>{failed ? `${failed} check${failed > 1 ? "s" : ""} failed` : "All checks passed"}</Badge>}
    </summary>
    {open && (!d ? <Loading /> : <div className="stack" style={{ paddingTop: 12 }}>
      {checks.length > 0 && <Verdict tone={failed ? "attention" : "done"}>{failed
        ? <><b>{plural(failed, "check")} failed</b> out of {checks.length}. This change should not ship as it is.</>
        : <><b>All {checks.length} checks passed.</b> The platform ran them itself and did not rely on the agent's report.</>}</Verdict>}
      {checks.length > 0 && <div className="stack" style={{ gap: 6 }}>{checks.map((c: any, i: number) => <div key={i}><CheckMark check={c} /> <b>{checkLabel(c.name)}</b> <span className="dim">{c.detail}</span></div>)}</div>}
      {scopeChecks.length > scopeBad.length && <Disclosure summary={`${plural(scopeChecks.length - scopeBad.length, "file")} within the allowed scope`}>
        {scopeChecks.filter((c) => c.passed).map((c, i) => <div key={i} style={{ marginBottom: 4 }}><CheckMark check={c} /> <span className="mono">{c.name}</span></div>)}
      </Disclosure>}
      <SkillEvidence evidence={d.execution?.skillEvidence} card={false} />
      <ToolEvidence attempt={d.execution} card={false} />
      {/* wave3-B4: the same subagent grouping as Run */}
      <ChildSessions sessions={groupChildren(d.events ?? [], false).children} card={false} />
      {d.changeSet ? <>
        <div className="row gap wrap">{files.map((f) => <span key={f} className="chip mono">{f}</span>)}</div>
        {diff ? <Diff text={diff} /> : <Empty>Loading the diff…</Empty>}
      </> : <p className="dim">This step produced no accepted change set{d.execution.error ? `: ${d.execution.error}` : ""}.</p>}
      {ev && <Provenance attempt={d.execution} environment={d.environment} ev={ev} />}
    </div>)}
  </details>;
}

/** The Review tab: what each step changed, and the independent checks behind it. */
export function Changes({ planId, packages, q }: { planId?: string; packages: PackageSummary[]; q: Record<string, string> }) {
  const [execs] = useApi<any[]>("/executions", { poll: 5000 });
  const mine = (execs ?? []).filter(e => e.planId === planId && (e.changeSetId || e.evidenceRef));
  // one entry per step: its latest accepted attempt, else its latest attempt
  const latest = packages.flatMap(p => {
    const tries = mine.filter(e => e.workPackageId === p.id).sort((a, b) => b.attempt - a.attempt);
    const pick = tries.find(e => e.state === "Succeeded") ?? tries[0];
    return pick ? [{ exec: pick, title: p.title, repository: p.repository }] : [];
  });
  if (!execs) return <Card><Loading /></Card>;
  if (!latest.length) return <Card><Empty>Nothing to review yet. Finished steps appear here with their changes and checks.</Empty></Card>;
  return <div className="stack">{latest.map(({ exec, title, repository }, i) =>
    <StepChange key={exec.executionId} exec={exec} title={title} repository={repository} startOpen={q.ex ? q.ex === exec.executionId : i === 0} />)}</div>;
}
