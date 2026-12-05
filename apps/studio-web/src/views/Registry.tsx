import React, { useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { Badge, Btn, Card, Field, Page, Segmented, Table, Tabs } from "../ui";
import { ScannerCatalog } from "./ScannerCatalog";

const NEXT: Record<string, string[]> = { proposed: ["validated", "retired"], validated: ["certified", "retired"], certified: ["active", "deprecated"], active: ["deprecated"], deprecated: ["retired", "active"], retired: [] };

export function Registry({ q, go }: { q: Record<string, string>; go: (to: string) => void }) {
  const tab = q.tab === "scanners" ? "scanners" : "components";
  return (
    <Page title="Environment Registry">
      <Tabs value={tab} onChange={value => go(value === "scanners" ? "registry?tab=scanners" : "registry")}
        tabs={[{ id: "components", label: "Components & skills" }, { id: "scanners", label: "Scanners" }]} />
      {tab === "scanners" ? <ScannerCatalog key={`${q.repo ?? ""}/${q.rkp ?? ""}`} query={q} go={go} /> : <EnvironmentComponents />}
    </Page>
  );
}

function EnvironmentComponents() {
  const [d, , reload] = useApi<any>("/registry/components");
  const [skills] = useApi<any[]>("/registry/skills");
  const [filter, setFilter] = useState("");
  const [cat, setCat] = useState("all");
  const [actor, setActor] = useState<"human" | "agent">("human");
  const [draft, setDraft] = useState(JSON.stringify({ id: "media.ffmpeg", category: "library", provides: ["media.ffmpeg"], versions: ["7.1.0"], platforms: ["linux-amd64", "linux-arm64"] }, null, 2));
  const { busy, run } = useAction();
  const comps: any[] = d?.components ?? [];
  const cats = ["all", ...Array.from(new Set(comps.map((c) => c.metadata.category))).sort()];
  const rows = comps.filter((c) => (cat === "all" || c.metadata.category === cat) && (!filter || JSON.stringify(c.spec.provides).includes(filter) || c.metadata.id.includes(filter)));
  const who = { type: actor, identity: actor === "human" ? "studio-user" : "EXEC-demo-agent" };

  return (
    <div className="stack">
      <p className="muted">Components move from proposed to certified to retired. Agents may propose; only people certify. Revision <span className="mono">{d?.revision}</span></p>
      <div className="grid g-side">
        <Card title={`Components (${rows.length})`} extra={<div className="row gap"><input placeholder="filter…" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ width: 160 }} /><select value={cat} onChange={(e) => setCat(e.target.value)} style={{ width: 130 }}>{cats.map((c) => <option key={c}>{c}</option>)}</select></div>} pad={false}>
          <Table rows={rows} cols={[
            { k: "id", h: "Component", r: (c) => <><b className="mono nowrap">{c.metadata.id}</b>{c.spec.provides.join(",") !== c.metadata.id && <div className="dim mono" style={{ fontSize: 11 }}>provides {c.spec.provides.filter((x: string) => x !== c.metadata.id).join(", ")}</div>}</> },
            { k: "cat", h: "Category", r: (c) => <span className="chip">{c.metadata.category}</span> },
            { k: "lc", h: "Lifecycle", r: (c) => <Badge>{c.metadata.lifecycle}</Badge> },
            { k: "v", h: "Versions", r: (c) => <span className="mono" style={{ fontSize: 11.5 }}>{(c.spec.versions ?? []).join(", ")}</span> },
            { k: "plat", h: "Platforms", r: (c) => <span className="dim nowrap" title={(c.spec.platforms ?? []).join(", ")} style={{ fontSize: 11.5 }}>{Array.from(new Set((c.spec.platforms ?? []).map((p: string) => p.split("-")[0]))).join(" · ")}</span> },
            { k: "x", h: "Transition", r: (c) => <div className="row gap wrap">{(NEXT[c.metadata.lifecycle] ?? []).map((to) => <Btn small key={to} busy={busy === `${c.metadata.id}→${to}`} onClick={() => run(`${c.metadata.id}→${to}`, () => api(`/registry/components/${c.metadata.id}/transition`, { to, actor: who }), reload)}>{to}</Btn>)}</div> }]} />
        </Card>
        <div className="stack">
          <Card title="Acting as">
            <Segmented value={actor} onChange={setActor} options={[{ id: "human", label: "Platform engineer" }, { id: "agent", label: "Agent" }]} />
            <p className="dim" style={{ fontSize: 12, marginTop: 8 }}>Switch to <b>Agent</b> and try certifying — the registry rejects it.</p>
          </Card>
          <Card title="Propose a component">
            <Field label="EnvironmentComponent spec (JSON)"><textarea value={draft} onChange={(e) => setDraft(e.target.value)} style={{ minHeight: 160, fontFamily: "var(--mono)", fontSize: 12 }} /></Field>
            <Btn kind="primary" busy={busy === "Propose"} onClick={() => run("Propose", () => api("/registry/components/propose", { component: JSON.parse(draft), actor: who }), reload)}>Propose</Btn>
          </Card>
          <Card title="Audit trail" pad={false}>
            <Table rows={(d?.audit ?? []).slice().reverse().slice(0, 20)} empty="No governance actions yet." cols={[
              { k: "c", h: "Component", r: (a) => <span className="mono">{a.componentId ?? a.id}</span> }, { k: "t", h: "Change", r: (a) => <>{a.from ?? ""} → <b>{a.to ?? a.action}</b></> }, { k: "a", h: "Actor", r: (a) => <span className="dim">{a.actor?.type}:{a.actor?.identity}</span> }]} />
          </Card>
          <Card title={`Skills (${skills?.length ?? 0})`} pad={false}>
            <Table rows={skills ?? []} cols={[{ k: "id", h: "Skill", r: (s) => <span className="mono">{s.id ?? s.metadata?.id}</span> }, { k: "req", h: "Requires", r: (s) => <span className="dim" style={{ fontSize: 11.5 }}>{(s.requires ?? s.capabilities ?? s.spec?.requires ?? []).map((x: any) => typeof x === "string" ? x : x.capability).join(", ")}</span> }]} />
          </Card>
        </div>
      </div>
    </div>
  );
}
