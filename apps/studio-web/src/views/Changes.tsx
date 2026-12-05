import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useApi } from "../hooks";
import { ago, Badge, Card, CheckMark, checkLabel, Disclosure, Empty, KV, Page, plural, short, Table, Verdict } from "../ui";

const hexOf = (ref?: string) => (ref ? ref.replace(/^artifact:\/\/sha256\//, "").replace(/^sha256:/, "") : "");

function Diff({ text }: { text: string }) {
  return <pre className="code" style={{ maxHeight: 600 }}>{text.split("\n").map((l, i) => {
    const c = l.startsWith("+++") || l.startsWith("---") ? "diff-meta" : l.startsWith("+") ? "diff-add" : l.startsWith("-") ? "diff-del" : l.startsWith("@@") ? "diff-hunk" : l.startsWith("diff ") ? "diff-file" : undefined;
    return <div key={i} className={c}>{l || " "}</div>;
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
  // Passing per-file scope checks are one line of noise each; a failing one is shown with the other checks.
  const scopeChecks: any[] = ev?.scopeValidation.checks ?? [];
  const scopeBad = scopeChecks.filter((c) => !c.passed);
  const checks: any[] = ev ? [...ev.acceptanceValidation.checks, ...scopeBad] : [];
  const failed = checks.filter((c) => !c.passed), warned = checks.filter((c) => c.passed && c.level === "warn");

  return (
    <Page title="Changes & Evidence" subtitle="What each agent changed, and the independent checks that decide whether it can ship.">
      <div className="grid g-side-l">
        <Card title="Change sets" pad={false}>
          <div className="tbl-fit"><Table rows={withChanges} empty="No change sets yet." onRow={(e) => setExId(e.executionId)} active={(e) => e.executionId === exId} cols={[
            { k: "wp", h: "Package", r: (e) => <><b>{e.workPackageId}</b> <span className="dim">attempt {e.attempt}</span><div className="sub">{e.harness}{e.startedAt ? ` · ${ago(e.startedAt)}` : ""}</div></> },
            { k: "state", h: "Outcome", r: (e) => <Badge>{e.state}</Badge> }]} /></div>
        </Card>
        {!d ? <Card><Empty>Select a change set.</Empty></Card> : <div className="stack">
          {ev && <Card title="Independent checks" extra={<Badge tone={failed.length ? "attention" : "done"}>{failed.length ? "Failed" : "Passed"}</Badge>}>
            <Verdict tone={failed.length ? "attention" : "done"}>{failed.length
              ? <><b>{plural(failed.length, "check")} failed</b> out of {checks.length}. This change should not ship as it is.</>
              : <><b>All {checks.length} checks passed</b>{warned.length ? `, with ${plural(warned.length, "warning")}` : ""}. The platform ran them itself and did not rely on the agent's report.</>}</Verdict>
            <div style={{ marginTop: 14 }}>{checks.map((c: any, i: number) => <div key={i} style={{ marginBottom: 6 }}><CheckMark check={c} /> <b title={c.name}>{checkLabel(c.name)}</b> <span className="dim">{c.detail}</span></div>)}</div>
            {scopeChecks.length > scopeBad.length && <Disclosure summary={`${plural(scopeChecks.length - scopeBad.length, "file")} within the allowed scope`}>
              {scopeChecks.filter((c) => c.passed).map((c, i) => <div key={i} style={{ marginBottom: 4 }}><CheckMark check={c} /> <span className="mono">{c.name}</span></div>)}
            </Disclosure>}
          </Card>}
          <Card title={<>Changes {d.changeSet && <span className="dim" style={{ fontWeight: 400 }}>· {plural(d.changeSet.changedFiles.length, "file")}</span>}</>}>
            {d.changeSet ? <>
              <div className="row gap wrap" style={{ marginBottom: 10 }}>{d.changeSet.changedFiles.map((f: string) => <span key={f} className="chip mono">{f}</span>)}</div>
              {diff ? <Diff text={diff} /> : <Empty>Loading diff…</Empty>}
            </> : <Empty>This attempt produced no accepted change set{d.execution.error ? `: ${d.execution.error}` : ""}.</Empty>}
          </Card>
          {ev && <Card><Disclosure summary="Technical details: provenance and the full evidence bundle">
            <KV items={[["Baseline commit", <span className="mono">{short(ev.sourceBaseline, 12)}</span>], ["Result commit", <span className="mono">{short(ev.resultCommit, 12)}</span>], ["Environment", <span className="mono">{short(ev.environmentDigest, 16)}</span>], ["Context", <span className="mono">{short(ev.contextDigest, 16)}</span>], ["Harness", ev.harnessVersion], ["Policy", <span className="mono">{ev.policyDecisionRef}</span>], ["Resources", `${ev.resourceUsage.wallSeconds}s wall · ${ev.resourceUsage.cpu} vCPU · ${ev.resourceUsage.memoryGB} GB`]]} />
            <h4>Evidence bundle (raw)</h4>
            <pre className="code" style={{ maxHeight: 320 }}>{JSON.stringify(ev, null, 2)}</pre>
          </Disclosure></Card>}
        </div>}
      </div>
    </Page>
  );
}
