import React, { useState } from "react";
import type { RepositoryKnowledge, RkpScannerCatalog, RkpScannerFinding, RkpScannerRun } from "../../../../packages/contracts/index.ts";
import { useApi } from "../hooks";
import { Badge, Btn, Card, Empty, ErrorBox, Field, Loading, plural, short, Table } from "../ui";
import { words } from "../rkpWords";

function catalogRoute(repo = "", rkp?: string, scanner?: string) {
  const params = new URLSearchParams({ tab: "scanners" });
  if (repo) params.set("repo", repo);
  if (rkp) params.set("rkp", rkp);
  if (scanner) params.set("scanner", scanner);
  return `registry?${params}`;
}

function outcome(scanner: RkpScannerRun | undefined) {
  if (!scanner) return "Did not run";
  if (scanner.observations) return "Findings recorded";
  return scanner.files === scanner.supersededFiles ? "Covered by another scanner" : "No findings";
}

const kindName = words;

export function ScannerCatalog({ query, go }: { query: Record<string, string>; go: (to: string) => void }) {
  const [catalog, catalogError] = useApi<RkpScannerCatalog>("/registry/scanners");
  const [repositories, repositoryError] = useApi<{ id: string; name: string }[]>("/repositories");
  const [search, setSearch] = useState("");
  const [family, setFamily] = useState("");
  const [activity, setActivity] = useState("");
  const repo = query.repo ?? "";
  const [runs, runsError] = useApi<RepositoryKnowledge[]>(repo ? `/repositories/${encodeURIComponent(repo)}/rkp` : null);
  const runId = query.rkp ?? runs?.[0]?.id;
  const endpoint = repo && runId ? `/repositories/${encodeURIComponent(repo)}/rkp/${encodeURIComponent(runId)}/scanners` : null;
  const [run, runError] = useApi<{ runId: string; scanners: RkpScannerRun[] | null }>(endpoint);
  const trace = run?.runId === runId ? run?.scanners : undefined;
  const byId = new Map(trace?.map(scanner => [scanner.id, scanner] as const));
  const scanners = (catalog?.scanners ?? []).slice();
  const registered = new Set(scanners.map(scanner => scanner.id));
  for (const scanner of byId.values()) {
    if (!registered.has(scanner.id)) scanners.push({ id: scanner.id, family: scanner.id.split(".")[0], version: scanner.version });
  }
  const families = Array.from(new Set(scanners.map(scanner => scanner.family))).sort();
  const needle = search.trim().toLowerCase();
  const rows = scanners.filter(scanner => (!family || scanner.family === family) &&
    [scanner.id, scanner.platformPack ?? ""].some(value => value.toLowerCase().includes(needle)) &&
    (!activity || byId.has(scanner.id) === (activity === "ran")));
  const count = rows.length === scanners.length ? String(scanners.length) : `${rows.length} of ${scanners.length}`;
  const selected = byId.get(query.scanner);
  // The run trace usually arrives before the catalog (which starts the analysis engine); wait for both so the list does not jump.
  const catalogLoading = !catalog && !catalogError;
  const listed = !catalogLoading && (catalog?.available || trace);

  return <div className="stack">
    <Card title="Repository scan">
      <div className="row gap wrap">
        <Field label="Repository">
          <select value={repo} onChange={event => go(catalogRoute(event.target.value))}>
            <option value="">Select a repository</option>
            {repositories?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </Field>
        {repo && <Field label="Analysis">
          <select value={runId ?? ""} disabled={!runs?.length} onChange={event => go(catalogRoute(repo, event.target.value))}>
            {!runs?.length && <option value="">{runs ? "Not analyzed yet" : "Loading…"}</option>}
            {runs?.map(item => <option key={item.id} value={item.id}>
              {short(item.commitSha, 8)} · {new Date(item.createdAt).toLocaleString()}
            </option>)}
          </select>
        </Field>}
        {trace && <span className="dim">{trace.length} scanners ran</span>}
        {repo && runId && <a href={`#/repositories?id=${encodeURIComponent(repo)}&rkp=${encodeURIComponent(runId)}`}>Open the knowledge report</a>}
      </div>
      <ErrorBox error={repositoryError ?? runsError ?? runError} />
      {endpoint && trace === undefined && !runError && <Loading />}
      {trace === null && <p className="muted">Scanner evidence wasn’t recorded for this run.</p>}
    </Card>
    {selected && endpoint && runId ? <ScannerEvidence key={`${selected.id}/${query.evidence ?? ""}/${query.path ?? ""}`}
      endpoint={endpoint} runId={runId} scanner={selected} evidence={query.evidence} path={query.path}
      scannerPath={catalogRoute(repo, runId, selected.id)} returnPath={catalogRoute(repo, runId)} /> : <Card title={listed ? `Scanners (${count})` : "Scanners"} pad={false}
      extra={listed && <div className="row gap wrap">
        <input type="search" aria-label="Search scanners" placeholder="Search scanners" value={search} onChange={event => setSearch(event.target.value)} style={{ width: 180 }} />
        <select aria-label="Scanner family" value={family} onChange={event => setFamily(event.target.value)} style={{ width: "auto" }}>
          <option value="">All families</option>
          {families.map(name => <option key={name}>{name}</option>)}
        </select>
        {trace && <select aria-label="Scanner activity" value={activity} onChange={event => setActivity(event.target.value)} style={{ width: "auto" }}>
          <option value="">All activity</option><option value="ran">Ran</option><option value="not-run">Did not run</option>
        </select>}
      </div>}>
      {catalogError && <ErrorBox error={catalogError} />}
      {catalogLoading ? <Loading /> :
        !catalog?.available && !trace ? <Empty>The scanner list isn’t available. Set up the repository analysis engine on the control plane to see it.</Empty> :
          <div className="tbl-fit">{!catalog?.available && <p className="muted" style={{ padding: "0 16px" }}>Only the scanners that ran in this scan are listed; the full scanner list isn’t available right now.</p>}
          <Table rows={rows} empty={scanners.length ? "No scanners match your filters." : "The analysis engine has no scanners registered."} cols={[
            { k: "id", h: "Scanner", r: row => <><b className="mono">{row.id}</b><div className="sub">{row.family}{row.platformPack ? ` · ${row.platformPack} pack` : ""} · version <span className="mono">{row.version}</span></div></> },
            ...(trace ? [
              { k: "outcome", h: "Run result", r: (row: { id: string }) => <Badge>{outcome(byId.get(row.id))}</Badge> },
              { k: "found", h: "Found", r: (row: { id: string }) => { const run = byId.get(row.id); return run ? <>{run.observations} in {plural(run.files, "file")}</> : "—"; } },
              { k: "evidence", h: "", r: (row: { id: string }) => byId.has(row.id) &&
                <a aria-label={`View evidence for ${row.id}`} href={`#/${catalogRoute(repo, runId, row.id)}`}>View evidence</a> },
            ] : []),
          ]} /></div>}
    </Card>}
  </div>;
}

function ScannerEvidence({ endpoint, runId, scanner, returnPath, scannerPath, evidence, path }: {
  endpoint: string; runId: string; scanner: RkpScannerRun; returnPath: string; scannerPath: string; evidence?: string; path?: string;
}) {
  const [kind, setKind] = useState("");
  const [offset, setOffset] = useState(0);
  const filter = new URLSearchParams({ kind, offset: String(offset) });
  if (evidence) filter.set("evidence", evidence);
  if (path) filter.set("path", path);
  const [page, error] = useApi<{
    runId: string; scanner: RkpScannerRun; kind: string; offset: number; pageSize: number; total: number; findings: RkpScannerFinding[];
  }>(`${endpoint}/${encodeURIComponent(scanner.id)}?${filter}`);
  const result = page?.runId === runId && page.scanner.id === scanner.id && page.kind === kind && page.offset === offset ? page : null;
  const kinds = Object.entries(scanner.kinds).sort(([a], [b]) => a.localeCompare(b));
  return <Card title={scanner.id} extra={<a href={`#/${returnPath}`}>Back to scanners</a>}>
    <div className="stack">
      <div className="row gap wrap">
        <Badge>{outcome(scanner)}</Badge><span className="mono">{scanner.version}</span>
        <span>{plural(scanner.files, "file")} scanned · {plural(scanner.observations, "finding")}</span>
        {scanner.diagnostics > 0 && <span>{plural(scanner.diagnostics, "warning")} while reading</span>}
        {scanner.supersededFiles > 0 && <span>{plural(scanner.supersededObservations, "finding")} in {plural(scanner.supersededFiles, "file")} replaced by a more specific scanner</span>}
      </div>
      {evidence && <div><a href={`#/${scannerPath}`}>Show all scanner findings</a></div>}
      {!evidence && kinds.length > 0 && <Field label="Finding type">
        <select value={kind} onChange={event => { setKind(event.target.value); setOffset(0); }}>
          <option value="">All findings ({scanner.observations})</option>
          {kinds.map(([name, count]) => <option key={name} value={name}>{kindName(name)} ({count})</option>)}
        </select>
      </Field>}
      {error ? <ErrorBox error={error} /> : !result ? <Loading /> : <>
        <Table rows={result.findings} empty={evidence ? "This evidence was not found in the selected scan." : "This scanner has no retained observations for this run."} cols={[
          { k: "kind", h: "Type", r: row => kindName(row.kind) },
          { k: "label", h: "Finding", r: row => row.label ?? "—" },
          { k: "source", h: "Pinned source evidence", r: (finding: RkpScannerFinding) => <details open={evidence ? true : undefined} key={finding.path + finding.evidenceId}>
            <summary className="mono">{finding.path}:{finding.line}{finding.endLine > finding.line ? `–${finding.endLine}` : ""}</summary>
            <pre className="code">{finding.excerpt}{finding.truncated && "\n…"}</pre>
            <small className="dim">{finding.evidenceId}{finding.masked && " · secrets redacted"}</small>
          </details> },
        ]} />
        {result.total > result.pageSize && <div className="row gap wrap">
          <span>{offset + 1}–{Math.min(offset + result.pageSize, result.total)} of {result.total}</span>
          <Btn small disabled={!offset} onClick={() => setOffset(offset - result.pageSize)}>Previous</Btn>
          <Btn small disabled={offset + result.pageSize >= result.total} onClick={() => setOffset(offset + result.pageSize)}>Next</Btn>
        </div>}
      </>}
    </div>
  </Card>;
}
