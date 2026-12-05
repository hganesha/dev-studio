import React, { useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { ago, Badge, Btn, Card, Disclosure, Field, KV, LinkBtn, Page, plural, Segmented, Table, Tabs } from "../ui";
import { ScannerCatalog } from "./ScannerCatalog";

/** The only moves the registry allows from each stage; the registry rejects anything else. */
const NEXT: Record<string, string[]> = { proposed: ["validated", "retired"], validated: ["certified", "retired"], certified: ["active", "deprecated"], active: ["deprecated"], deprecated: ["retired", "active"], retired: [] };
const STAGES = ["proposed", "validated", "certified", "active", "deprecated", "retired"];
/** Plain-language meaning of each stage and of each move. */
const MEANING: Record<string, string> = {
  proposed: "Suggested, not reviewed yet.", validated: "Reviewed, not yet certified.", certified: "Certified by a person.",
  active: "In active use.", deprecated: "Being phased out.", retired: "Retired. Kept for history.",
};
const ACTION = (from: string, to: string) => to === "validated" ? "Mark validated" : to === "certified" ? "Certify" : to === "active" ? (from === "deprecated" ? "Reactivate" : "Activate") : to === "deprecated" ? "Deprecate" : "Retire";

export function Registry({ q, go }: { q: Record<string, string>; go: (to: string) => void }) {
  const tab = q.tab === "scanners" ? "scanners" : "components";
  return (
    <Page title="Environment Registry" subtitle="The tools, services and skills an environment can be built from, and who approved them.">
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
  const [stage, setStage] = useState("all");
  const [selId, setSelId] = useState<string | null>(null);
  const [actor, setActor] = useState<"human" | "agent">("human");
  const [draft, setDraft] = useState(JSON.stringify({ id: "media.ffmpeg", category: "library", provides: ["media.ffmpeg"], versions: ["7.1.0"], platforms: ["linux-amd64", "linux-arm64"] }, null, 2));
  const { busy, run } = useAction();
  const comps: any[] = d?.components ?? [];
  const cats = ["all", ...Array.from(new Set(comps.map((c) => c.metadata.category))).sort()];
  const rows = comps.filter((c) => (cat === "all" || c.metadata.category === cat) && (stage === "all" || c.metadata.lifecycle === stage)
    && (!filter || JSON.stringify(c.spec.provides).includes(filter) || c.metadata.id.includes(filter)));
  const who = { type: actor, identity: actor === "human" ? "studio-user" : "EXEC-demo-agent" };
  const proposed = comps.filter((c) => c.metadata.lifecycle === "proposed").length;
  const sel = comps.find((c) => c.metadata.id === selId);
  const audit = (d?.audit ?? []).slice().reverse().slice(0, 20);
  const move = (c: any, to: string) => run(`${c.metadata.id}→${to}`, () => api(`/registry/components/${c.metadata.id}/transition`, { to, actor: who }), reload);

  return (
    <div className="stack">
      {proposed > 0 && <div className="warnbox row between wrap gap"><span><b>{plural(proposed, "proposed component")}</b> {proposed === 1 ? "is" : "are"} waiting for a person to review.</span><Btn small onClick={() => { setStage("proposed"); setCat("all"); setFilter(""); }}>Show {proposed === 1 ? "it" : "them"}</Btn></div>}
      <p className="muted">Agents may propose a component. Only a person can certify it. {d?.revision && <span className="dim" title="Registry revision"><span className="mono">{d.revision}</span></span>}</p>
      <div className="grid g-side">
        <Card title={`Components (${rows.length})`} pad={false}>
          <div className="row gap wrap" style={{ padding: "0 24px 14px" }}>
            <input aria-label="Filter components" placeholder="Filter by name…" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ flex: "1 1 150px", width: "auto", minWidth: 0 }} />
            <select aria-label="Category" value={cat} onChange={(e) => setCat(e.target.value)} style={{ width: "auto", maxWidth: 170 }}>{cats.map((c) => <option key={c} value={c}>{c === "all" ? "All categories" : c}</option>)}</select>
            <select aria-label="Status" value={stage} onChange={(e) => setStage(e.target.value)} style={{ width: "auto", maxWidth: 150 }}><option value="all">Any status</option>{STAGES.map((s) => <option key={s} value={s}>{s[0].toUpperCase() + s.slice(1)}</option>)}</select>
          </div>
          <div className="tbl-fit"><Table rows={rows} empty="No components match." onRow={(c) => setSelId(c.metadata.id)} active={(c) => c.metadata.id === selId} cols={[
            { k: "id", h: "Component", r: (c) => <><LinkBtn pressed={c.metadata.id === selId} onClick={() => setSelId(c.metadata.id)}><span className="mono">{c.metadata.id}</span></LinkBtn>{c.spec.provides.join(",") !== c.metadata.id && <div className="sub mono">provides {c.spec.provides.filter((x: string) => x !== c.metadata.id).join(", ")}</div>}</> },
            { k: "cat", h: "Category", r: (c) => <span className="chip nowrap">{c.metadata.category}</span> },
            { k: "lc", h: "Status", r: (c) => <Badge>{c.metadata.lifecycle}</Badge> },
            { k: "v", h: "Versions", r: (c) => <span className="mono" style={{ fontSize: 11.5 }}>{(c.spec.versions ?? []).join(", ")}</span> }]} /></div>
        </Card>
        <div className="stack">
          <Card className="detail-card" title={sel ? <span className="mono">{sel.metadata.id}</span> : "Selected component"} extra={sel && <Badge>{sel.metadata.lifecycle}</Badge>}>
            {!sel ? <p className="muted">Select a component to see where it stands and move it forward.</p> : <>
              <p className="muted" style={{ marginBottom: 12 }}>{MEANING[sel.metadata.lifecycle] ?? ""}{sel.metadata.description ? ` ${sel.metadata.description}` : ""}</p>
              <div className="row gap wrap" style={{ marginBottom: 14 }}>
                {(NEXT[sel.metadata.lifecycle] ?? []).map((to) => <Btn key={to} kind={["validated", "certified", "active"].includes(to) ? "primary" : "default"} busy={busy === `${sel.metadata.id}→${to}`} onClick={() => move(sel, to)}>{ACTION(sel.metadata.lifecycle, to)}</Btn>)}
                {!(NEXT[sel.metadata.lifecycle] ?? []).length && <span className="dim">No further moves.</span>}
              </div>
              <KV items={[["Category", sel.metadata.category], ["Provides", <span className="mono">{sel.spec.provides.join(", ")}</span>], ["Versions", <span className="mono">{(sel.spec.versions ?? []).join(", ") || "—"}</span>],
                ["Platforms", (sel.spec.platforms ?? []).join(", ") || "—"], ["Origin", sel.metadata.provenance ?? "—"]]} />
            </>}
            <div style={{ marginTop: 16 }}>
              <div className="field-l" style={{ marginBottom: 6 }}>Acting as</div>
              <Segmented value={actor} onChange={setActor} options={[{ id: "human", label: "Platform engineer" }, { id: "agent", label: "Agent" }]} />
              <p className="dim" style={{ fontSize: 12.5, marginTop: 8 }}>Switch to <b>Agent</b> and try to certify something. The registry will refuse.</p>
            </div>
          </Card>
          <Card title="Propose a component"><Disclosure summary="Write a component specification">
            <Field label="EnvironmentComponent spec (JSON)"><textarea value={draft} onChange={(e) => setDraft(e.target.value)} style={{ minHeight: 160, fontFamily: "var(--mono)", fontSize: 12 }} /></Field>
            <Btn kind="primary" busy={busy === "Propose"} onClick={() => run("Propose", () => api("/registry/components/propose", { component: JSON.parse(draft), actor: who }), reload)}>Propose</Btn>
          </Disclosure></Card>
          <Card title="Activity"><Disclosure open={audit.length > 0} summary={audit.length ? `Audit trail (${audit.length} recent)` : "Audit trail (nothing yet)"}>
            {audit.length === 0 ? <p className="dim">No governance actions yet.</p> : audit.map((a: any, i: number) => <div key={i} style={{ marginBottom: 10 }}>
              <span className="mono">{a.componentId ?? a.id}</span> <span>{a.from && a.from !== "-" ? `${a.from} → ` : "new, "}<b>{a.to ?? a.action}</b></span>
              <div className="sub">{typeof a.actor === "string" ? a.actor : `${a.actor?.type}:${a.actor?.identity}`}{a.at ? ` · ${ago(a.at)}` : ""}</div>
            </div>)}
          </Disclosure>
            <Disclosure summary={`Skills (${skills?.length ?? 0})`}>
              {(skills ?? []).map((s) => <div key={s.id ?? s.metadata?.id} style={{ marginBottom: 8 }}>
                <span className="mono">{s.id ?? s.metadata?.id}</span>
                <div className="sub">{(s.requires ?? s.capabilities ?? s.spec?.requires ?? []).map((x: any) => typeof x === "string" ? x : x.capability).join(", ") || "needs nothing extra"}</div>
              </div>)}
            </Disclosure>
          </Card>
        </div>
      </div>
    </div>
  );
}
