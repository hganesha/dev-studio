import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { Badge, Btn, Card, Disclosure, Empty, Field, KV, Page, plural, short, Table, Tabs, time } from "../ui";
import type { RepositoryBinding, RepositoryKnowledge, RkpSummary } from "../../../../packages/contracts/index.ts";
import { BINDING_WORDS } from "./Connections";
import { BindingDetail } from "./CiTimeline"; // wave2-B1
import { componentKind, coverageLabel, coverageValue, evidenceStatus, topologyLabel, words } from "../rkpWords";

const RKP_GROUPS: Record<string, string> = {
  contracts: "APIs, contracts and events", data: "Data and storage", deployment: "Build and deployment",
  jobs: "Jobs and programs", tests: "Tests", ai: "AI integrations", business: "Business knowledge",
};

/** Repository detail: whether the repository is bound to the GitHub App (wave1-B5), and through what. */
function GitHubBinding({ binding }: { binding?: RepositoryBinding }) {
  if (!binding) return <span className="dim">Not bound to a GitHub App installation</span>;
  return <span className="row gap wrap">
    <Badge tone={binding.state === "bound" ? "done" : "attention"}>{BINDING_WORDS[binding.state]}</Badge>
    <span><b>{binding.owner}/{binding.name}</b> <span className="dim">· installation {binding.installationId} · {binding.host}</span></span>
    {binding.fetched && <span className="dim mono" title={`Fetched ${binding.fetched.at}`}>{binding.fetched.branch}@{short(binding.fetched.commit, 8)}</span>}
    {binding.reason && <span className="dim">{binding.reason}</span>}
  </span>;
}

function Citations({ values }: { values?: { path: string; line: number }[] }) {
  return <>{values?.slice(0, 2).map(citation => <div className="mono dim" style={{ overflowWrap: "anywhere" }} key={`${citation.path}:${citation.line}`}>{citation.path}:{citation.line}</div>)}</>;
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
      {runs?.length === 0 ? <>Not studied yet. On <a href="#/work">Work</a>, open Advanced options and choose “Study the existing code first”.</> : "Loading repository knowledge…"}
    </Empty> : <div className="stack">
      <div>
        <div className="row gap wrap"><Badge tone={analysis.analysis.status === "complete" ? "ok" : "warn"}>{analysis.analysis.status === "complete" ? "Complete" : "Partial"}</Badge>
          <span>{topologyLabel(analysis.summary.topology)} · {plural(analysis.analysis.counts.files ?? 0, "file")} · {plural(analysis.analysis.counts.entities ?? 0, "entity", "entities")} read</span></div>
        {analysis.analysis.scannersRef && <div style={{ marginTop: 8 }}><a href={`#/registry?tab=scanners&repo=${repositoryId}&rkp=${runId}`}>View scanner evidence</a></div>}
      </div>
      <Disclosure summary="Run details">
        <KV items={[
          ["Commit", <span className="mono">{analysis.analysis.commitSha}</span>],
          ["Models", Object.values(analysis.summary.models).join(" · ") || "Rules only"],
          ["Evidence", `${analysis.analysis.counts.evidence ?? 0} cited spans`],
          ["Decided by", Object.entries(analysis.summary.decisions).map(([key, count]) => `${words(key)}: ${count}`).join(" · ") || "—"],
          ["Left undecided", Object.entries(analysis.summary.abstentions).map(([key, count]) => `${words(key)}: ${count}`).join(" · ") || "None"],
          ["Manifest", <a target="_blank" rel="noreferrer" href={`/api/artifacts/${analysis.analysis.manifestRef.split("/").at(-1)}`}>Open manifest</a>],
        ]} />
      </Disclosure>
      <div className="tbl-fit"><h4>Services and component classifications</h4><Table rows={analysis.summary.components} empty="No components classified."
        cols={[{ k: "name", h: "Component", r: row => <><b>{row.name}</b><div className="sub">{row.root ? <span className="mono">{row.root}</span> : "Repository root"}</div></> }, { k: "kind", h: "Kind", r: row => componentKind(row.kind) },
          { k: "status", h: "Evidence", r: row => { const status = evidenceStatus(row.status); return <Badge tone={status.tone}>{status.label}</Badge>; } }, { k: "citations", h: "Source", r: row => <Citations values={row.citations} /> }]} /></div>
      <div className="stack">{Object.entries(RKP_GROUPS).map(([key, title]) => {
        const group = analysis.summary.groups?.[key];
        if (!group?.total) return null;
        return <details key={key} className="rkp-group" open={key === "contracts" || key === "deployment" ? true : undefined}>
          <summary>{title} <span className="dim">{group.items.length < group.total ? `${group.items.length} of ${group.total}` : group.total}</span></summary>
          <div className="tbl-fit"><Table rows={group.items} cols={[{ k: "name", h: "Name" }, { k: "kind", h: "Kind", r: row => words(row.kind) },
            { k: "source", h: "Source", r: row => <Citations values={row.citations} /> }]} /></div>
        </details>;
      })}</div>
      <Disclosure summary={`Inventory by kind (${Object.keys(analysis.summary.kinds).length})`}><div className="row gap wrap">
        {Object.entries(analysis.summary.kinds).sort(([a], [b]) => a.localeCompare(b)).map(([kind, count]) =>
          <span className="chip" key={kind}>{words(kind)} · {count}</span>)}
      </div></Disclosure>
      <Disclosure summary="Coverage"><Table rows={Object.entries(analysis.summary.coverage).map(([domain, totals]) => ({ domain, ...totals }))}
        cols={[{ k: "domain", h: "What was checked", r: row => coverageLabel(row.domain) }, { k: "coverage", h: "Covered", r: row => coverageValue(row.numerator, row.denominator) }]} /></Disclosure>
    </div>}
  </Card>;
}

export function Repositories({ q, go }: { q: Record<string, string>; go: (to: string) => void }) {
  const [repos, err, reload] = useApi<any[]>("/repositories");
  const [overview] = useApi<{ edition: string }>("/overview");
  const [bindings] = useApi<RepositoryBinding[]>("/github/bindings");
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
    <Page title="Repository Explorer" subtitle="What each repository depends on, with the file and line behind every finding. Inferred items need your approval.">
      {err && <div className="errbox">{err}</div>}
      <div className="grid g-side-l">
        <div className="stack">
          <Card title="Repositories" pad={false}>
            <Table rows={repos ?? []} onRow={(r) => setSelId(r.id)} active={(r) => r.id === selId} empty="No repositories registered."
              cols={[{ k: "name", h: "Name", r: (r) => <><b>{r.name}</b><div className="sub">{r.profile?.summary ?? r.kind}</div></> },
                { k: "c", h: "", r: (r) => r.profile?.conflicts ? <Badge tone="attention">{plural(r.profile.conflicts, "conflict")}</Badge> : <span className="dim nowrap">{plural(r.profile?.facts ?? 0, "dependency", "dependencies")}</span> }]} />
          </Card>
          {overview?.edition === "local-developer" && <Card title="Register a repository">
            <Field label="Absolute path on this machine"><input value={path} onChange={(e) => setPath(e.target.value)} placeholder="/home/me/src/my-service" /></Field>
            <Btn kind="primary" disabled={!path} busy={busy === "Register"} onClick={() => run("Register", () => api("/repositories/register", { path }), (r: any) => { reload(); setSelId(r.id); setPath(""); })}>Register & scan</Btn>
          </Card>}
          {overview?.edition === "hosted" && <a href="#/work">Import from GitHub in Work</a>}
        </div>
        <div className="stack">
          {!repo ? <Empty>Select a repository.</Empty> : !profile ? <Card><Empty>Scanning…</Empty></Card> : <>
            <Card title={<>{repo.name} <span className="dim mono" style={{ fontWeight: 400 }} title={`Scanned at commit ${profile.commitSha}`}>{short(profile.commitSha, 8)}</span></>}
              extra={<div className="row gap">
                <Btn small busy={busy === "Re-scan"} onClick={() => run("Re-scan", () => api(`/repositories/${repo.id}/inspect`, {}), setProfile)}>Re-scan</Btn>
                <Btn small busy={busy === "Snapshot"} onClick={() => run("Snapshot", () => api(`/repositories/${repo.id}/snapshot`, {}))}>Snapshot</Btn>
                <Btn small kind="primary" onClick={() => go(`environments?repo=${repo.id}`)}>Compile environment</Btn></div>}>
              <KV items={[
                ["Stack", [...profile.languages, ...profile.frameworks, ...profile.buildSystems, ...profile.packageManagers].join(", ") || "Nothing detected"],
                ["Git", <span className="row gap wrap">{profile.git?.branch ?? (profile.git?.isGit ? "detached" : "not a git repo")}
                  {profile.git?.dirty ? <Badge tone="attention">Uncommitted changes</Badge> : <Badge tone="done">Clean</Badge>}</span>],
                ["Delivery", `${profile.strategy.delivery} · ${profile.strategy.checkout} checkout`],
                ["GitHub", <GitHubBinding binding={bindings?.filter(b => b.repositoryId === repo.id).sort((a, b) => Number(b.state === "bound") - Number(a.state === "bound"))[0]} />],
              ]} />
              {/* wave2-B1: what the binding's installation grants, and the branch's required checks when GitHub reports them */}
              {(() => { const b = bindings?.find(x => x.repositoryId === repo.id && x.state === "bound"); return b ? <Disclosure summary="GitHub permissions and required checks"><BindingDetail key={b.id} bindingId={b.id} /></Disclosure> : null; })()}
              {profile.strategy.notes.length > 0 && <div className="note" style={{ marginTop: 12 }}>{profile.strategy.notes.map((n: string) => <div key={n}>• {n}</div>)}</div>}
              <Disclosure summary="More details">
                <KV items={[["Path", <span className="mono">{repo.path}</span>], ["CI", profile.ciSystems.join(", ") || "—"], ["Agent instructions", profile.agentInstructions.join(", ") || "—"],
                  ["Scenarios", <div className="row gap wrap">{profile.strategy.scenarios.map((s: string) => <span key={s} className="chip">{s}</span>)}</div>],
                  ["Services", profile.services.map((s: any) => `${s.name} (${s.image ?? s.source})`).join(", ") || "—"]]} />
              </Disclosure>
            </Card>
            {profile.conflicts.length > 0 && <Card title={<span style={{ color: "var(--tone-attn-fg)" }}>The repository disagrees with itself</span>}>
              {profile.conflicts.map((c: any, i: number) => <div key={i} style={{ marginBottom: 10 }}>
                <b className="mono">{c.capability}</b>: {c.facts.map((f: any) => <span key={f.path} className="chip mono" style={{ marginLeft: 6, overflowWrap: "anywhere" }}>{f.constraint} @ {f.path}</span>)}
                <div className="dim" style={{ marginTop: 4 }}>{c.message ?? c.detail}</div>
                {c.resolutionOptions && <ul style={{ margin: "4px 0 0 18px", color: "var(--muted)" }}>{c.resolutionOptions.map((o: string) => <li key={o}>{o}</li>)}</ul>}
              </div>)}
            </Card>}
            <Card pad={false}>
              <div style={{ padding: "4px 14px 0" }}><Tabs value={tab} onChange={setTab} tabs={[{ id: "facts", label: `Dependencies (${profile.facts.length})` }, { id: "modules", label: `Modules (${profile.modules.length})` }, { id: "raw", label: "Profile JSON" }]} /></div>
              {tab === "facts" && <div className="tbl-fit"><Table rows={profile.facts} cols={[
                { k: "capability", h: "Needs", r: (f) => <><span className="mono">{f.capability}</span> <span className="dim mono">{f.versionConstraint ?? ""}</span>{f.requiredFor && <div className="sub">for {f.requiredFor}</div>}</> },
                { k: "classification", h: "Status", r: (f) => <Badge>{f.classification}</Badge> },
                { k: "src", h: "Found in", r: (f) => <span className="mono dim">{f.source.path}{f.source.lineRange ? `:${f.source.lineRange[0]}` : ""}</span> }]} /></div>}
              {tab === "modules" && <div className="tbl-fit"><Table rows={profile.modules} cols={[{ k: "path", h: "Path", r: (m) => <span className="mono">{m.path}</span> }, { k: "kind", h: "Kind" }, { k: "name", h: "Name" }]} /></div>}
              {tab === "raw" && <div className="card-body"><pre className="code">{JSON.stringify(profile, null, 2)}</pre></div>}
            </Card>
          </>}
          {repo && <KnowledgeReports key={`${repo.id}:${q.rkp ?? ""}`} repositoryId={repo.id} initial={repo.id === q.id ? q.rkp : undefined} />}
        </div>
      </div>
    </Page>
  );
}
