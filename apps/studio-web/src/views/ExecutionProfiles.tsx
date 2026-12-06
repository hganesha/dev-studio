import React, { useState } from "react";
import { api, ApiError } from "../api";
import { useAction, useApi } from "../hooks";
import { Badge, Btn, Card, Disclosure, Empty, Field, Table } from "../ui";
import { integrationLabels, type EffectiveSetting, type ExecutionPlan, type ExecutionProfile, type SettingScope } from "../../../../packages/contracts/index";
import type { ModelConnectionsView } from "./ModelProviders";

/**
 * Execution profiles (wave2-B2): a named choice of agent, its integration, a model connection and a tier table. Settings →
 * Agents lists and edits them; a project or the workspace picks one in Settings → Projects, and a plan keeps the one its
 * task had when it was made.
 */
const AGENTS: [string, string][] = [["claude", "Claude Code"], ["codex", "Codex"], ["opencode", "OpenCode"], ["pi", "Pi"], ["fixture", "Conformance fixture"]];
const agentName = (id: string) => AGENTS.find(([k]) => k === id)?.[1] ?? id;
const LEVELS = ["low", "medium", "high"] as const;
const SCOPE_WORDS: Record<SettingScope, string> = {
  task: "the task", repository: "a repository", project: "the project", workspace: "the workspace", installation: "this installation", seed: "Studio's default",
};

// names of the profiles last loaded, so a setting's value reads as a name wherever it is described
const names = new Map<string, string>();
/** Profile names for describing a setting's value; the list it reads is kept fresh by `useExecutionProfiles`. */
export const profileLabel = (id: unknown) => !id ? "No profile: each agent runs as set up on its runner" : `Profile “${names.get(String(id)) ?? String(id)}”`;
export function useExecutionProfiles() {
  const [list, error, reload] = useApi<ExecutionProfile[]>("/execution-profiles");
  for (const p of list ?? []) names.set(p.id, p.name);
  return [list, error, reload] as const;
}

/** The select a scope uses to choose a profile, or to inherit one. */
export function ProfileSelect({ label, value, inherit, disabled, onChange }: { label: string; value: string; inherit: string; disabled?: boolean; onChange: (v: string) => void }) {
  const [list] = useExecutionProfiles();
  return <select aria-label={label} disabled={disabled} value={value} onChange={e => onChange(e.target.value)}>
    <option value={inherit}>Use inherited default</option>
    {(list ?? []).map(p => <option key={p.id} value={p.id}>{p.name} · {agentName(p.harness)}</option>)}
    {value !== inherit && list && !list.some(p => p.id === value) && <option value={value}>A removed profile</option>}
  </select>;
}

/**
 * The plan's route: the profile it pinned (agent, integration, model connection and where its traffic may go), or that it
 * runs as before profiles. Before approval, the task's own profile can be chosen; it applies to the next plan.
 */
export function PlanProfile({ plan, initiativeId }: { plan: ExecutionPlan; initiativeId: string }) {
  const [effective, , reload] = useApi<{ settings: { executionProfile: EffectiveSetting<string | null> } }>(`/effective-settings?initiativeId=${encodeURIComponent(initiativeId)}`);
  const [connections] = useApi<ModelConnectionsView>("/model-connections");
  const [choice, setChoice] = useState<string | null>(null);
  const { busy, run } = useAction();
  const pinned = plan.executionProfile;
  const bound = pinned?.connectionId ? connections?.connections.find(c => c.id === pinned.connectionId) : undefined;
  const setting = effective?.settings.executionProfile;
  const differs = setting && (setting.value ?? undefined) !== pinned?.id;
  const value = choice ?? (setting?.source === "task" ? setting.value ?? "" : "");
  const save = () => run("Choose execution profile", () => api(`/initiatives/${initiativeId}/execution-profile`, { profileId: value || null }), () => { setChoice(null); void reload(); });
  return <div className="stack" style={{ gap: 6, marginBottom: 12 }}>
    <div><b>Execution profile</b> · {pinned
      ? <>{pinned.name}: {agentName(pinned.harness)}{pinned.integration !== "auto" ? ` (${integrationLabels[pinned.integration]})` : ""}, {bound
        ? <>model connection {bound.name}{bound.state === "revoked" ? <> <Badge tone="attention">Revoked</Badge></> : ""}, model traffic only to {bound.hosts.join(", ")} on Docker</>
        : "the runner's own key and endpoints"} <span className="dim">· chosen by {SCOPE_WORDS[pinned.source]}</span></>
      : <span className="dim">None. Steps run as set up on their runner.</span>}</div>
    {differs && <span className="dim">The task now resolves to {profileLabel(setting!.value).replace(/^Profile /, "")} (from {SCOPE_WORDS[setting!.source]}). Make a new plan to use it.</span>}
    {!plan.approved && <div className="row gap wrap" style={{ alignItems: "flex-end" }}>
      <ProfileSelect label="This task's execution profile" value={value} inherit="" disabled={!!setting?.lock} onChange={setChoice} />
      <Btn small disabled={choice === null} busy={busy === "Choose execution profile"} onClick={save}>Use for this task</Btn>
      {setting?.lock && <span className="dim">Locked by {SCOPE_WORDS[setting.lock.scope]}: {setting.lock.reason}</span>}
    </div>}
  </div>;
}

type Draft = { name: string; harness: string; integration: string; connectionId: string; tiers: Record<string, string> };
const empty: Draft = { name: "", harness: "claude", integration: "auto", connectionId: "", tiers: {} };

/** Settings → Agents → Execution profiles. */
export function ExecutionProfiles() {
  const [list, error, reload] = useExecutionProfiles();
  const [connections] = useApi<ModelConnectionsView>("/model-connections");
  const [workspace] = useApi<{ settings: { executionProfile: EffectiveSetting<string | null> } }>("/effective-settings?studioWorkspaceId=default", { deps: [list] });
  const [editing, setEditing] = useState<ExecutionProfile | null>(null);
  const [draft, setDraft] = useState<Draft>(empty);
  const { busy, run } = useAction();
  const active = connections?.connections.filter(c => c.state === "active") ?? [];
  const connectionName = (id?: string) => !id ? <span className="dim">Runner's own key</span>
    : connections?.connections.find(c => c.id === id)?.state === "revoked" ? <span>{connections.connections.find(c => c.id === id)!.name} <Badge tone="attention">Revoked</Badge></span>
    : connections?.connections.find(c => c.id === id)?.name ?? id;
  const edit = (p: ExecutionProfile | null) => {
    setEditing(p);
    setDraft(p ? { name: p.name, harness: p.harness, integration: p.integration, connectionId: p.connectionId ?? "",
      tiers: Object.fromEntries(LEVELS.map(level => [level, p.modelTiers?.[p.harness]?.[level]?.model ?? ""])) } : empty);
  };
  const body = () => {
    const tiers = Object.fromEntries(LEVELS.filter(level => draft.tiers[level]?.trim()).map(level => [level, { model: draft.tiers[level].trim() }]));
    return { name: draft.name.trim(), harness: draft.harness, integration: draft.integration, connectionId: draft.connectionId || null,
      modelTiers: Object.keys(tiers).length ? { [draft.harness]: tiers } : null };
  };
  const save = () => run(editing ? "Save profile" : "Add profile", async () => {
    try { return editing ? await api(`/execution-profiles/${editing.id}`, { revision: editing.revision, ...body() }, "PUT") : await api("/execution-profiles", body()); }
    catch (e) { if (e instanceof ApiError && e.status === 409 && e.body?.code === "stale-revision") void reload(); throw e; }
  }, () => { edit(null); void reload(); });
  const remove = (p: ExecutionProfile) => { if (confirm(`Remove ${p.name}? Plans already made with it keep their copy.`)) run("Remove profile", () => api(`/execution-profiles/${p.id}?revision=${p.revision}`, undefined, "DELETE"), reload); };
  const integrations = Object.entries(integrationLabels).filter(([id]) => id.startsWith(draft.harness + "."));
  const usable = active.filter(c => connections?.providers[c.provider]?.harnesses.includes(draft.harness));
  const chosen = workspace?.settings.executionProfile;

  return (
    <section className="page" aria-label="Execution profiles">
      <h2 className="section-h">Execution profiles</h2>
      <p className="muted" style={{ marginTop: 0 }}>A profile names the agent, how Studio drives it, the model connection its runs use and, optionally, its own models per tier.
        A project or the workspace picks one in Settings → Projects. A plan keeps the profile it was made with; tasks without one run as before.</p>
      {error && <div className="errbox">{error}</div>}
      {chosen && <p>Workspace default: <b>{profileLabel(chosen.value)}</b> <span className="dim">· from {SCOPE_WORDS[chosen.source]}{chosen.lock ? `, locked: ${chosen.lock.reason}` : ""}</span></p>}
      {!list ? <Empty>Loading…</Empty> : <Card pad={false}>
        <Table rows={list} empty="No execution profiles yet." cols={[
          { k: "name", h: "Profile", r: (p: ExecutionProfile) => <b>{p.name}</b> },
          { k: "harness", h: "Agent", r: (p: ExecutionProfile) => agentName(p.harness) },
          { k: "integration", h: "Integration", r: (p: ExecutionProfile) => p.integration === "auto" ? <span className="dim">Automatic</span> : integrationLabels[p.integration] },
          { k: "connection", h: "Model connection", r: (p: ExecutionProfile) => connectionName(p.connectionId) },
          { k: "tiers", h: "Models", r: (p: ExecutionProfile) => p.modelTiers?.[p.harness] ? LEVELS.filter(l => p.modelTiers![p.harness]![l]?.model).map(l => `${l}: ${p.modelTiers![p.harness]![l]!.model}`).join(", ") : <span className="dim">Tier table</span> },
          { k: "actions", h: "", r: (p: ExecutionProfile) => <span className="row gap"><Btn small onClick={() => edit(p)}>Edit</Btn><Btn small kind="ghost" busy={busy === "Remove profile"} onClick={() => remove(p)}>Remove</Btn></span> },
        ]} />
      </Card>}
      <Disclosure summary={editing ? `Edit ${editing.name}` : "Add an execution profile"} open={!!editing}>
        <div className="stack">
          <div className="grid g2" style={{ gap: "0 12px" }}>
            <Field label="Name"><input value={draft.name} placeholder="Claude through the gateway" onChange={e => setDraft({ ...draft, name: e.target.value })} /></Field>
            <Field label="Agent"><select aria-label="Agent" value={draft.harness} onChange={e => setDraft({ ...draft, harness: e.target.value, integration: "auto", connectionId: "", tiers: {} })}>
              {AGENTS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></Field>
            <Field label="Integration" hint="Automatic picks what the runner supports. A named integration is required: a run stops with a reason if the runner lacks it.">
              <select aria-label="Integration" value={draft.integration} onChange={e => setDraft({ ...draft, integration: e.target.value })}>
                <option value="auto">Automatic</option>{integrations.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></Field>
            <Field label="Model connection" hint={usable.length ? "Docker runs may reach only this connection's hosts." : "Add a model provider in Settings → Connections to bind one."}>
              <select aria-label="Model connection" value={draft.connectionId} onChange={e => setDraft({ ...draft, connectionId: e.target.value })}>
                <option value="">None: the runner's own key and endpoints</option>{usable.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
          </div>
          <Field label="Models per tier (optional)" hint="Empty uses the tier table. A policy lock on model tiers takes precedence.">
            <div className="row gap wrap">{LEVELS.map(level => <input key={level} aria-label={`Profile ${level} model`} placeholder={`${level} tier`} value={draft.tiers[level] ?? ""}
              onChange={e => setDraft({ ...draft, tiers: { ...draft.tiers, [level]: e.target.value } })} style={{ width: 160 }} />)}</div>
          </Field>
          <div className="row gap">
            <Btn kind="primary" disabled={!draft.name.trim()} busy={busy === "Save profile" || busy === "Add profile"} onClick={save}>{editing ? "Save profile" : "Add profile"}</Btn>
            {editing && <Btn kind="ghost" onClick={() => edit(null)}>Cancel</Btn>}
          </div>
        </div>
      </Disclosure>
    </section>
  );
}
