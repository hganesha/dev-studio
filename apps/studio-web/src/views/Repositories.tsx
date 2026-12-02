import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { Badge, Btn, Card, Empty, Field, KV, Page, short, Table, Tabs, time } from "../ui";
import type { RepositoryKnowledge, RkpSummary } from "../../../../packages/contracts/index.ts";

const RKP_GROUPS: Record<string, string> = {
  contracts: "APIs, contracts and events", data: "Data and storage", deployment: "Build and deployment",
  jobs: "Jobs and programs", tests: "Tests", ai: "AI integrations", business: "Business knowledge",
};

function Citations({ values }: { values?: { path: string; line: number }[] }) {
  return <>{values?.slice(0, 2).map(citation => <div className="mono dim" key={`${citation.path}:${citation.line}`}>{citation.path}:{citation.line}</div>)}</>;
}

function KnowledgeReports({ repositoryId, initial }: { repositoryId: string; initial?: string }) {
  const [runs, listError] = useApi<RepositoryKnowledge[]>(`/repositories/${repositoryId}/rkp`);
  const [selected, select] = useState(initial);
  const runId = selected ?? runs?.[0]?.id;
  const [report, error] = useApi<{ analysis: RepositoryKnowledge; summary: RkpSummary }>(
    runId ? `/repositories/${repositoryId}/rkp/${runId}` : null);
  const analysis = report?.analysis.id === runId ? report : null;
  return <Card title="Repository knowledge (RKP)" extra={runs?.length ? <select aria-label="RKP run" value={runId}
    onChange={event => select(event.target.value)}>
    {runs.map(run => <option value={run.id} key={run.id}>{short(run.commitSha, 8)} · {time(run.createdAt)}</option>)}
  </select> : null}>
    {listError || error ? <div className="errbox">{listError ?? error}</div> : !analysis ? <Empty>
      {runs?.length === 0 ? <>Run brownfield RKP analysis from <a href="#/launchpad">Launchpad</a>.</> : "Loading repository knowledge…"}
    </Empty> : <div className="stack">
      <KV items={[
        ["Status", <Badge tone={analysis.analysis.status === "complete" ? "ok" : "warn"}>{analysis.analysis.status}</Badge>],
        ["Commit", <span className="mono">{analysis.analysis.commitSha}</span>],
        ["Topology", analysis.summary.topology ?? "Unknown"],
        ["Models", Object.values(analysis.summary.models).join(" · ") || "Rules only"],
        ["Inventory", `${analysis.analysis.counts.files ?? 0} files · ${analysis.analysis.counts.entities ?? 0} entities · ${analysis.analysis.counts.evidence ?? 0} evidence spans`],
        ["Decisions", Object.entries(analysis.summary.decisions).map(([key, count]) => `${key.replaceAll("_", " ")} ${count}`).join(" · ") || "—"],
        ["Abstentions", Object.entries(analysis.summary.abstentions).map(([key, count]) => `${key.replaceAll("_", " ")} ${count}`).join(" · ") || "None"],
        ["Manifest", <a target="_blank" rel="noreferrer" href={`/api/artifacts/${analysis.analysis.manifestRef.split("/").at(-1)}`}>Open manifest</a>],
      ]} />
      {analysis.analysis.scannersRef && <div><a href={`#/registry?tab=scanners&repo=${repositoryId}&rkp=${runId}`}>View scanner evidence</a></div>}
      <div><h4>Services and component classifications</h4><Table rows={analysis.summary.components} empty="No components classified."
        cols={[{ k: "name", h: "Component" }, { k: "root", h: "Root", r: row => row.root || "." }, { k: "kind", h: "Kind" },
          { k: "status", h: "Evidence status" }, { k: "citations", h: "Source", r: row => <Citations values={row.citations} /> }]} /></div>
      <div className="stack">{Object.entries(RKP_GROUPS).map(([key, title]) => {
        const group = analysis.summary.groups?.[key];
        if (!group?.total) return null;
        return <details key={key} className="rkp-group" open={key === "contracts" || key === "deployment" ? true : undefined}>
          <summary>{title} <span className="dim">{group.items.length < group.total ? `${group.items.length} of ${group.total}` : group.total}</span></summary>
          <Table rows={group.items} cols={[{ k: "name", h: "Name" }, { k: "kind", h: "Kind" },
            { k: "source", h: "Source", r: row => <Citations values={row.citations} /> }]} />
        </details>;
      })}</div>
      <div><h4>Inventory by kind</h4><div className="row gap wrap">
        {Object.entries(analysis.summary.kinds).sort(([a], [b]) => a.localeCompare(b)).map(([kind, count]) =>
          <span className="chip" key={kind}>{kind} · {count}</span>)}
      </div></div>
      <div><h4>Coverage</h4><Table rows={Object.entries(analysis.summary.coverage).map(([domain, totals]) => ({ domain, ...totals }))}
        cols={[{ k: "domain", h: "Domain" }, { k: "coverage", h: "Observed / Total", r: row => `${row.numerator} / ${row.denominator}` }]} /></div>
    </div>}
  </Card>;
}

export function Repositories({ q, go }: { q: Record<string, string>; go: (to: string) => void }) {
  const [repos, err, reload] = useApi<any[]>("/repositories");
  const [selId, setSelId] = useState<string | null>(q.id ?? null);
  const [profile, setProfile] = useState<any>(null);
  const [tab, setTab] = useState("facts");
  const [path, setPath] = useState("");
  const { busy, run } = useAction();
  useEffect(() => { if (!selId && repos?.length) setSelId(repos[0].id); }, [repos, selId]);
  useEffect(() => { if (q.id) setSelId(q.id); }, [q.id]);
  useEffect(() => { setProfile(null); if (selId) api(`/repositories/${selId}/profile`).then(setProfile).catch(() => {}); }, [selId]);
  const repo = repos?.find((r) => r.id === selId);

  return (
    <Page title="Repository Explorer" subtitle="Multi-ecosystem scanning (§9): every dependency fact carries provenance and a classification. Inferred facts are never auto-authorised.">
      {err && <div className="errbox">{err}</div>}
      <div className="grid g-side-l">
        <div className="stack">
          <Card title="Repositories" pad={false}>
            <Table rows={repos ?? []} onRow={(r) => setSelId(r.id)} active={(r) => r.id === selId} empty="No repositories registered."
              cols={[{ k: "name", h: "Name", r: (r) => <><b>{r.name}</b><div className="dim" style={{ fontSize: 11.5 }}>{r.profile?.summary ?? r.kind}</div></> },
                { k: "c", h: "", r: (r) => r.profile?.conflicts ? <Badge tone="bad">{r.profile.conflicts} conflict</Badge> : <Badge tone="muted">{r.profile?.facts ?? 0} facts</Badge> }]} />
          </Card>
          <Card title="Register a repository">
            <Field label="Absolute path on this machine"><input value={path} onChange={(e) => setPath(e.target.value)} placeholder="/home/me/src/my-service" /></Field>
            <Btn kind="primary" disabled={!path} busy={busy === "Register"} onClick={() => run("Register", () => api("/repositories/register", { path }), (r: any) => { reload(); setSelId(r.id); setPath(""); })}>Register & scan</Btn>
          </Card>
        </div>
        <div className="stack">
          {!repo ? <Empty>Select a repository.</Empty> : !profile ? <Card><Empty>Scanning…</Empty></Card> : <>
            <Card title={<>{repo.name} <span className="dim mono" style={{ fontWeight: 400 }}>{short(profile.commitSha, 10)}</span></>}
              extra={<div className="row gap">
                <Btn small busy={busy === "Re-scan"} onClick={() => run("Re-scan", () => api(`/repositories/${repo.id}/inspect`, {}), setProfile)}>Re-scan</Btn>
                <Btn small busy={busy === "Snapshot"} onClick={() => run("Snapshot", () => api(`/repositories/${repo.id}/snapshot`, {}))}>Snapshot</Btn>
                <Btn small kind="primary" onClick={() => go(`environments?repo=${repo.id}`)}>Compile environment</Btn></div>}>
              <div className="grid g2">
                <KV items={[["Path", <span className="mono">{repo.path}</span>], ["Languages", profile.languages.join(", ") || "—"], ["Frameworks", profile.frameworks.join(", ") || "—"], ["Build", [...profile.buildSystems, ...profile.packageManagers].join(", ") || "—"], ["CI", profile.ciSystems.join(", ") || "—"], ["Agent instructions", profile.agentInstructions.join(", ") || "—"]]} />
                <KV items={[["Branch", profile.git?.branch ?? (profile.git?.isGit ? "detached" : "not a git repo")], ["Working tree", profile.git?.dirty ? <Badge tone="warn">dirty — {profile.git.modified.length} modified, {profile.git.untracked.length} untracked</Badge> : <Badge tone="ok">clean</Badge>], ["Scenarios", <div className="row gap wrap">{profile.strategy.scenarios.map((s: string) => <span key={s} className="chip">{s}</span>)}</div>], ["Checkout", profile.strategy.checkout], ["Delivery", profile.strategy.delivery], ["Services", profile.services.map((s: any) => `${s.name} (${s.image ?? s.source})`).join(", ") || "—"]]} />
              </div>
              {profile.strategy.notes.length > 0 && <div className="note" style={{ marginTop: 12 }}>{profile.strategy.notes.map((n: string) => <div key={n}>• {n}</div>)}</div>}
            </Card>
            {profile.conflicts.length > 0 && <Card title={<span style={{ color: "var(--bad)" }}>Declaration conflicts</span>}>
              {profile.conflicts.map((c: any, i: number) => <div key={i} style={{ marginBottom: 10 }}>
                <b className="mono">{c.capability}</b>: {c.facts.map((f: any) => <span key={f.path} className="chip mono" style={{ marginLeft: 6 }}>{f.constraint} @ {f.path}</span>)}
                <div className="dim" style={{ marginTop: 4 }}>{c.message ?? c.detail}</div>
                {c.resolutionOptions && <ul style={{ margin: "4px 0 0 18px", color: "var(--muted)" }}>{c.resolutionOptions.map((o: string) => <li key={o}>{o}</li>)}</ul>}
              </div>)}
            </Card>}
            <Card pad={false}>
              <div style={{ padding: "4px 14px 0" }}><Tabs value={tab} onChange={setTab} tabs={[{ id: "facts", label: `Dependency facts (${profile.facts.length})` }, { id: "modules", label: `Modules (${profile.modules.length})` }, { id: "raw", label: "Profile JSON" }]} /></div>
              {tab === "facts" && <Table rows={profile.facts} cols={[
                { k: "capability", h: "Capability", r: (f) => <span className="mono">{f.capability}</span> },
                { k: "v", h: "Constraint", r: (f) => <span className="mono">{f.versionConstraint ?? "*"}</span> },
                { k: "classification", h: "Class", r: (f) => <Badge>{f.classification}</Badge> },
                { k: "requiredFor", h: "For" },
                { k: "src", h: "Provenance", r: (f) => <span className="mono dim">{f.source.path}{f.source.lineRange ? `:${f.source.lineRange[0]}` : ""}</span> }]} />}
              {tab === "modules" && <Table rows={profile.modules} cols={[{ k: "path", h: "Path", r: (m) => <span className="mono">{m.path}</span> }, { k: "kind", h: "Kind" }, { k: "name", h: "Name" }]} />}
              {tab === "raw" && <div className="card-body"><pre className="code">{JSON.stringify(profile, null, 2)}</pre></div>}
            </Card>
          </>}
          {repo && <KnowledgeReports key={`${repo.id}:${q.rkp ?? ""}`} repositoryId={repo.id} initial={repo.id === q.id ? q.rkp : undefined} />}
        </div>
      </div>
    </Page>
  );
}
