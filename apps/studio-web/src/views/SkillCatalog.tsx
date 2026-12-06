import React, { useState } from "react";
import { useApi } from "../hooks";
import { Badge, Card, Code, Empty, KV, LinkBtn, Loading, short, Table } from "../ui";
import type { SkillBundle, SkillSpec } from "../../../../packages/contracts/index.ts";
import { POLICY_WORDS } from "../skillWords";

interface CatalogEntry { skill: SkillSpec; digest: string; kind: "workflow" | "domain"; bundle: SkillBundle | null; bundleProblems?: string[] }
interface Catalog { skills: CatalogEntry[]; unattachedBundles: SkillBundle[]; problems: { id: string; problems: string[] }[]; discovery: Record<string, { root: string; note: string }> }

const ORIGIN: Record<string, string> = { bundled: "Bundled with Studio", "upstream-package": "Upstream package", "studio-authored": "Studio-authored" };
const KIND: Record<string, string> = { "skill-file": "Skill file", "native-workflow": "Native workflow", "task-brief": "Task brief" };

/** Registry → Skills (docs/workchunk-b-scope-and-skills.md B3.6): the canonical skills, their bundles and where each can run natively. */
export function SkillCatalog() {
  const [catalog, error] = useApi<Catalog>("/skills");
  const [filter, setFilter] = useState("");
  const [kind, setKind] = useState("all");
  const [native, setNative] = useState("all");
  const [selId, setSelId] = useState<string | null>(null);
  if (error) return <Card><Empty>{error}</Empty></Card>;
  if (!catalog) return <Card><Loading /></Card>;
  const harnesses = [...new Set(catalog.skills.flatMap(e => e.bundle?.bindings.filter(b => b.kind !== "task-brief").map(b => b.integrationId) ?? []))].sort();
  const rows = catalog.skills.filter(e => (kind === "all" || e.kind === kind)
    && (native === "all" || (native === "none" ? !e.bundle : e.bundle?.bindings.some(b => b.integrationId === native && b.kind !== "task-brief")))
    && (!filter || `${e.skill.id} ${e.skill.description}`.toLowerCase().includes(filter.toLowerCase())));
  const sel = catalog.skills.find(e => e.skill.id === selId);
  const broken = catalog.skills.filter(e => e.bundleProblems).length + catalog.problems.length;
  return <div className="stack">
    {broken > 0 && <div className="warnbox">{broken} skill bundle{broken === 1 ? " does" : "s do"} not load. Skills that name one cannot be planned until it is fixed.</div>}
    <p className="muted">A skill is an approved procedure. A bundle carries it as a SKILL.md that an agent can load natively; without a bundle, or where no native binding fits, the procedure goes in the task brief.</p>
    <div className="grid g-side">
      <Card title={`Skills (${rows.length})`} pad={false}>
        <div className="row gap wrap" style={{ padding: "0 24px 14px" }}>
          <input aria-label="Filter skills" placeholder="Filter by name…" value={filter} onChange={e => setFilter(e.target.value)} style={{ flex: "1 1 150px", width: "auto", minWidth: 0 }} />
          <select aria-label="Skill kind" value={kind} onChange={e => setKind(e.target.value)} style={{ width: "auto" }}>
            <option value="all">Workflow and domain</option><option value="workflow">Workflow skills</option><option value="domain">Domain skills</option></select>
          <select aria-label="Native binding" value={native} onChange={e => setNative(e.target.value)} style={{ width: "auto" }}>
            <option value="all">Any binding</option><option value="none">Task brief only</option>{harnesses.map(h => <option key={h} value={h}>Native on {h}</option>)}</select>
        </div>
        <div className="tbl-fit"><Table rows={rows} empty="No skills match." onRow={e => setSelId(e.skill.id)} active={e => e.skill.id === selId} cols={[
          { k: "id", h: "Skill", r: e => <><LinkBtn pressed={e.skill.id === selId} onClick={() => setSelId(e.skill.id)}><span className="mono">{e.skill.id}</span></LinkBtn><div className="sub">{e.skill.description}</div></> },
          { k: "v", h: "Version", r: e => <span className="mono">{e.skill.version}</span> },
          { k: "b", h: "Runs as", r: e => e.bundleProblems ? <Badge tone="attention">Bundle broken</Badge>
            : e.bundle ? <span className="chip nowrap">Bundle · {e.bundle.bindings.filter((b: { kind: string }) => b.kind !== "task-brief").length} native</span> : <span className="dim">Task brief</span> }]} /></div>
      </Card>
      <Card className="detail-card" title={sel ? <span className="mono">{sel.skill.id}</span> : "Selected skill"} extra={sel && <span className="mono dim">{sel.skill.version}</span>}>
        {!sel ? <p className="muted">Select a skill to see its requirements, acceptance, source and bindings.</p> : <SkillDetail entry={sel} discovery={catalog.discovery} />}
      </Card>
    </div>
    {(catalog.unattachedBundles.length > 0 || catalog.problems.length > 0) && <Card title="Other bundles">
      {catalog.unattachedBundles.map(b => <div key={b.id}><span className="mono">{b.id}</span> <span className="dim">names {b.skillId}, which is not in the skill registry</span></div>)}
      {catalog.problems.map(p => <div key={p.id} className="errbox"><b className="mono">{p.id}</b>: {p.problems.join("; ")}</div>)}
    </Card>}
  </div>;
}

function SkillDetail({ entry, discovery }: { entry: CatalogEntry; discovery: Catalog["discovery"] }) {
  const { skill, bundle } = entry;
  return <div className="stack">
    <p className="muted" style={{ margin: 0 }}>{skill.description}</p>
    <section><h4 style={{ marginTop: 0 }}>Requirements</h4>
      {skill.requires.length ? <div className="row gap wrap">{skill.requires.map(r => <span key={r.capability} className="chip mono">{r.capability}{r.versionConstraint ? ` ${r.versionConstraint}` : ""}</span>)}</div> : <p className="dim">Needs nothing extra.</p>}
    </section>
    <section><h4 style={{ marginTop: 0 }}>Acceptance</h4>
      <KV items={[["Verifier", skill.verifier ? <span className="mono">{skill.verifier}</span> : "The step's own acceptance checks"], ["Output", skill.output === "report" ? "Findings report" : skill.output === "change" ? "Code change" : "—"],
        ...(skill.inputs?.length ? [["Inputs", skill.inputs.join(", ")] as [string, React.ReactNode]] : [])]} />
      <ol style={{ marginBottom: 0 }}>{skill.procedure.map((step, i) => <li key={i}>{step}</li>)}</ol>
    </section>
    <section><h4 style={{ marginTop: 0 }}>Source</h4>
      <KV items={[["Skill digest", <span className="mono" title={entry.digest}>{short(entry.digest, 16)}</span>],
        ...(bundle ? [
          ["Bundle", <span className="mono">{bundle.id}</span>], ["Origin", `${ORIGIN[bundle.origin] ?? bundle.origin} · ${bundle.sourceRevision}`], ["License", bundle.license],
          ["Bundle digest", <span className="mono" title={bundle.bundleDigest}>{short(bundle.bundleDigest, 16)}</span>],
          ["Files", bundle.files.map(f => f.path).join(", ")], ["Default policy", POLICY_WORDS[bundle.bindingPolicy] ?? bundle.bindingPolicy],
        ] as [string, React.ReactNode][] : [["Bundle", entry.bundleProblems ? <span className="errbox">{entry.bundleProblems.join("; ")}</span> : "None: runs from the task brief everywhere"] as [string, React.ReactNode]])]} />
      {bundle && bundle.proposedBehaviour.length > 0 && <div className="warnbox" style={{ marginTop: 8 }}>SKILL.md proposes {bundle.proposedBehaviour.map(p => `${p.field} (${p.value})`).join(", ")}. Execution policy has not accepted it, so native bindings are downgraded to the task brief.</div>}
    </section>
    {bundle && <section><h4 style={{ marginTop: 0 }}>Bindings</h4>
      <Table rows={bundle.bindings} cols={[
        { k: "i", h: "Integration", r: b => <span className="mono">{b.integrationId}</span> },
        { k: "k", h: "Kind", r: b => KIND[b.kind] ?? b.kind },
        { k: "p", h: "Staged at", r: b => b.stagedPath ? <span className="mono" title={discovery[b.integrationId]?.note}>{b.stagedPath}/</span> : <span className="dim">{b.kind === "skill-file" ? "No discovery path" : "—"}</span> },
        { k: "t", h: "Tools", r: b => b.requiredTools?.join(", ") ?? <span className="dim">—</span> }]} />
      <p className="dim" style={{ marginTop: 8 }}>Any other integration runs this skill from the task brief, when the step's policy allows it.</p>
    </section>}
    {bundle && <SkillText id={skill.id} />}
  </div>;
}

function SkillText({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  const [detail] = useApi<{ skillMd: string | null }>(open ? `/skills/${encodeURIComponent(id)}` : null);
  return <details className="disclosure" onToggle={e => setOpen(e.currentTarget.open)}><summary>SKILL.md</summary>
    {!detail ? <Loading /> : detail.skillMd ? <Code max={360}>{detail.skillMd}</Code> : <Empty>Not available.</Empty>}
  </details>;
}
