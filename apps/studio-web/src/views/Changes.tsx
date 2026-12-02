import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useApi } from "../hooks";
import { Badge, Card, Empty, KV, Page, short, Table } from "../ui";

const hexOf = (ref?: string) => (ref ? ref.replace(/^artifact:\/\/sha256\//, "").replace(/^sha256:/, "") : "");

function Diff({ text }: { text: string }) {
  return <pre className="code" style={{ maxHeight: 600 }}>{text.split("\n").map((l, i) => {
    const c = l.startsWith("+++") || l.startsWith("---") ? "#8b97ab" : l.startsWith("+") ? "#6ee0b4" : l.startsWith("-") ? "#ff9a9a" : l.startsWith("@@") ? "#a58bff" : l.startsWith("diff ") ? "#7aa0ff" : undefined;
    return <div key={i} style={{ color: c }}>{l || " "}</div>;
  })}</pre>;
}

export function Changes({ q }: { q: Record<string, string> }) {
  const [execs] = useApi<any[]>("/executions", { poll: 5000 });
  const withChanges = (execs ?? []).filter((e) => e.changeSetId || e.evidenceRef);
  const [exId, setExId] = useState<string | null>(q.ex ?? null);
  useEffect(() => { if (!exId && withChanges.length) setExId(withChanges[0].executionId); }, [withChanges.length, exId]);
  const [d] = useApi<any>(exId ? `/executions/${exId}` : null);
  const [diff, setDiff] = useState<string>("");
  useEffect(() => { setDiff(""); const ref = d?.changeSet?.diffRef; if (ref) api<string>(`/artifacts/${hexOf(ref)}`).then((t) => setDiff(typeof t === "string" ? t : JSON.stringify(t, null, 2))).catch(() => setDiff("(diff unavailable)")); }, [d?.changeSet?.diffRef]);
  const ev = d?.evidence;

  return (
    <Page title="Changes & Evidence" subtitle="Every change set is captured from an isolated worktree and paired with an ExecutionEvidence bundle (§39).">
      <div className="grid g-side-l">
        <Card title="Change sets" pad={false}>
          <Table rows={withChanges} empty="No change sets yet." onRow={(e) => setExId(e.executionId)} active={(e) => e.executionId === exId} cols={[
            { k: "wp", h: "Package", r: (e) => <><b>{e.workPackageId}</b> <span className="dim">#{e.attempt} · {e.harness}</span></> },
            { k: "state", h: "Outcome", r: (e) => <Badge>{e.state}</Badge> }]} />
        </Card>
        {!d ? <Card><Empty>Select a change set.</Empty></Card> : <div className="stack">
          {ev && <div className="grid g2">
            <Card title="Verification" extra={<Badge tone={ev.acceptanceValidation.passed ? "ok" : "bad"}>{ev.acceptanceValidation.passed ? "passed" : "failed"}</Badge>}>
              {[...ev.scopeValidation.checks.slice(0, 6), ...ev.acceptanceValidation.checks].map((c: any, i: number) => <div key={i} style={{ marginBottom: 6 }}><span className={c.passed ? "check-ok" : "check-bad"}>{c.passed ? "✓" : "✗"}</span> <b>{c.name}</b> <span className="dim">{c.detail}</span></div>)}
            </Card>
            <Card title="Provenance">
              <KV items={[["Baseline", <span className="mono">{short(ev.sourceBaseline, 12)}</span>], ["Result commit", <span className="mono">{short(ev.resultCommit, 12)}</span>], ["Environment", <span className="mono">{short(ev.environmentDigest, 16)}</span>], ["Context", <span className="mono">{short(ev.contextDigest, 16)}</span>], ["Harness", ev.harnessVersion], ["Policy", ev.policyDecisionRef], ["Resources", `${ev.resourceUsage.wallSeconds}s wall · ${ev.resourceUsage.cpu} vCPU · ${ev.resourceUsage.memoryGB} GB`]]} />
            </Card>
          </div>}
          <Card title={<>Diff {d.changeSet && <span className="dim" style={{ fontWeight: 400 }}>— {d.changeSet.changedFiles.length} files vs {short(d.changeSet.baseline, 10)}</span>}</>}>
            {d.changeSet ? <>
              <div className="row gap wrap" style={{ marginBottom: 10 }}>{d.changeSet.changedFiles.map((f: string) => <span key={f} className="chip mono">{f}</span>)}</div>
              {diff ? <Diff text={diff} /> : <Empty>Loading diff…</Empty>}
            </> : <Empty>This attempt produced no accepted change set{d.execution.error ? ` — ${d.execution.error}` : ""}.</Empty>}
          </Card>
          {ev && <Card title="Evidence bundle (raw)"><pre className="code" style={{ maxHeight: 320 }}>{JSON.stringify(ev, null, 2)}</pre></Card>}
        </div>}
      </div>
    </Page>
  );
}
