import React, { useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { ago, Badge, Btn, Card, Disclosure, Empty, Field, KV, plural } from "../ui";
import type { Project, ToolConnection } from "../../../../packages/contracts/index.ts";

/** What GET /api/tool-connections returns (wave3-B2). Never a credential: only its state. */
export interface ToolConnectionsView {
  connections: (ToolConnection & { credential: { state: "ready" | "suspended" | "missing" | "revoked"; detail: string };
    resources: { id: string; repository: string; state: string }[]; projects: { id: string; name: string }[] })[];
  sources: { sourceId: string; provider: "github-app"; origin: string; label: string; resources: { id: string; repository: string; studioWorkspaceId: string }[] }[];
  tools: { id: string; description: string }[];
}
const CREDENTIAL: Record<ToolConnectionsView["connections"][number]["credential"]["state"], { tone: string; label: string }> = {
  ready: { tone: "done", label: "Ready" }, suspended: { tone: "attention", label: "Suspended" }, missing: { tone: "attention", label: "Disconnected" }, revoked: { tone: "neutral", label: "Revoked" },
};

/**
 * Settings → Connections → Tool connections (wave3-B2): managed connections a Studio tool reads through, approved for a
 * workspace. Projects choose from them; a step that requires a connected tool waits until its project has one.
 */
export function ToolConnections() {
  const [view, error, reload] = useApi<ToolConnectionsView>("/tool-connections");
  const [projects, , reloadProjects] = useApi<Project[]>("/projects");
  const current = view?.connections.filter(c => c.state !== "revoked") ?? [];
  const revoked = view?.connections.filter(c => c.state === "revoked") ?? [];
  const both = () => { reload(); reloadProjects(); };
  return (
    <section className="stack" aria-label="Tool connections">
      <h2 className="section-h">Tool connections</h2>
      <p className="muted" style={{ marginTop: 0 }}>A tool connection lets a Studio tool read from a connected service for a project's steps, such as CI results the GitHub App reports.
        Studio makes each request itself, for that step's own pull request only. The agent never receives a token.</p>
      {error && <div className="errbox">{error}</div>}
      {!view ? <Empty>Loading…</Empty> : <>
        {current.map(c => <ToolConnectionCard key={c.id} connection={c} projects={(projects ?? []).filter(p => p.studioWorkspaceId === c.studioWorkspaceId)} reload={both} />)}
        <AddToolConnection view={view} reload={reload} first={!current.length} />
        {revoked.length > 0 && <Disclosure summary={`Revoked tool connections (${revoked.length})`}>
          {revoked.map(c => <p key={c.id} className="dim">{c.name} ({c.origin}), revoked {ago(c.revokedAt)}{c.revokedBy ? ` by ${c.revokedBy}` : ""}</p>)}
        </Disclosure>}
      </>}
    </section>
  );
}

function ToolConnectionCard({ connection: c, projects, reload }: { connection: ToolConnectionsView["connections"][number]; projects: Project[]; reload: () => void }) {
  const { busy, run } = useAction();
  const refresh = () => run("Refresh", () => api(`/tool-connections/${c.id}/refresh`, {}), reload);
  const revoke = () => {
    const using = c.projects.length ? ` ${plural(c.projects.length, "project")} (${c.projects.map(p => p.name).join(", ")}) will stop reading through it.` : "";
    if (confirm(`Revoke ${c.name}? Tools stop reading through it at once.${using}`)) run("Revoke", () => api(`/tool-connections/${c.id}/revoke`, { revision: c.revision }), reload);
  };
  const choose = (project: Project, on: boolean) => {
    const ids = new Set(project.toolConnectionIds ?? []);
    if (on) ids.add(c.id); else ids.delete(c.id);
    run(on ? `Use in ${project.name}` : `Stop using in ${project.name}`, () => api(`/projects/${project.id}/tool-connections`, { connectionIds: [...ids] }, "PUT"), reload);
  };
  const credential = CREDENTIAL[c.credential.state];
  return (
    <Card title={<>{c.name} <span className="dim" style={{ fontWeight: 400 }}>GitHub App</span></>}
      extra={<div className="row gap"><Btn small busy={busy === "Refresh"} onClick={refresh}>Refresh</Btn><Btn small kind="danger" busy={busy === "Revoke"} onClick={revoke}>Revoke</Btn></div>}>
      <KV items={[
        ["Origin", <span className="mono">{c.origin}</span>],
        ["Allowed repositories", c.resources.map(r => r.repository).join(", ")],
        ["Tools", c.tools.map(t => t.id).join(", ")],
        ["Credential", <span><Badge tone={credential.tone}>{credential.label}</Badge> <span className="dim">{c.credential.detail}</span></span>],
        ["Last check", !c.probe ? <span className="dim">Not checked yet</span>
          : <span>{c.probe.ok ? <Badge tone="done">Readable</Badge> : <Badge tone="attention">Needs attention</Badge>} {c.probe.detail} <span className="dim">{ago(c.probe.at)}</span></span>],
        ["Projects", projects.length ? <span className="row gap wrap">{projects.map(p => (
          <label key={p.id} className="row gap" style={{ gap: 4 }}>
            <input type="checkbox" aria-label={`Use ${c.name} in ${p.name}`} checked={!!p.toolConnectionIds?.includes(c.id)} onChange={e => choose(p, e.target.checked)} />{p.name}
          </label>))}</span> : <span className="dim">No project in this workspace yet</span>],
      ]} />
    </Card>
  );
}

function AddToolConnection({ view, reload, first }: { view: ToolConnectionsView; reload: () => void; first: boolean }) {
  const sources = view.sources.filter(s => s.resources.length);
  const [draft, setDraft] = useState<{ name: string; sourceId: string; resourceIds: string[]; tools: string[] }>({ name: "", sourceId: "", resourceIds: [], tools: view.tools.map(t => t.id) });
  const { busy, run } = useAction();
  const source = sources.find(s => s.sourceId === draft.sourceId) ?? sources[0];
  const toggle = (key: "resourceIds" | "tools", id: string, on: boolean) => setDraft(d => ({ ...d, [key]: on ? [...d[key], id] : d[key].filter(x => x !== id) }));
  const save = () => run("Add tool connection", () => api("/tool-connections", { name: draft.name.trim(), provider: "github-app", sourceId: source!.sourceId,
    studioWorkspaceId: source!.resources.find(r => draft.resourceIds.includes(r.id))?.studioWorkspaceId, resourceIds: draft.resourceIds, tools: draft.tools }),
    () => { setDraft(d => ({ ...d, name: "", resourceIds: [] })); reload(); });
  const form = !source ? <p className="dim" style={{ margin: 0 }}>Connect a GitHub App and bind a repository above first. A tool connection reads only through a connected App.</p> : <div className="stack">
    <div className="grid g2" style={{ gap: "0 12px" }}>
      <Field label="Name"><input value={draft.name} placeholder="Team CI results" onChange={e => setDraft({ ...draft, name: e.target.value })} /></Field>
      <Field label="Reads through" hint={<span className="mono">{source.origin}</span>}>
        <select aria-label="Reads through" value={source.sourceId} onChange={e => setDraft({ ...draft, sourceId: e.target.value, resourceIds: [] })}>
          {sources.map(s => <option key={s.sourceId} value={s.sourceId}>{s.label}</option>)}</select></Field>
    </div>
    <Field label="Allowed repositories" hint="Tools may read only these, and only for a step's own pull request.">
      <div className="row gap wrap">{source.resources.map(r => <label key={r.id} className="row gap" style={{ gap: 4 }}>
        <input type="checkbox" checked={draft.resourceIds.includes(r.id)} onChange={e => toggle("resourceIds", r.id, e.target.checked)} />{r.repository}</label>)}</div>
    </Field>
    <Field label="Tools">
      <div className="stack">{view.tools.map(t => <label key={t.id} className="row gap" style={{ gap: 4 }}>
        <input type="checkbox" checked={draft.tools.includes(t.id)} onChange={e => toggle("tools", t.id, e.target.checked)} /><span className="mono">{t.id}</span> <span className="dim">{t.description}</span></label>)}</div>
    </Field>
    <div><Btn kind="primary" disabled={!draft.name.trim() || !draft.resourceIds.length || !draft.tools.length} busy={busy === "Add tool connection"} onClick={save}>Approve connection</Btn></div>
  </div>;
  return first ? <Card title="Add a tool connection">{form}</Card> : <Disclosure summary="Add a tool connection">{form}</Disclosure>;
}
