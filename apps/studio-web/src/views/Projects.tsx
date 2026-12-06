import React, { useEffect, useState } from "react";
import { api, ApiError } from "../api";
import { useAction, useApi } from "../hooks";
import { Badge, Btn, Card, ErrorBox, Field, LinkBtn, Loading, Page, plural } from "../ui";
import { usePromptVariants } from "./PromptVariants";
import { Repositories } from "./Repositories";
import { SkillProfile } from "./SkillProfile"; // wave2-B4
import { ProfileSelect, profileLabel, useExecutionProfiles } from "./ExecutionProfiles"; // wave2-B2
import { describePlannerRoute, PlannerRouteSelect } from "./PlannerRoute"; // wave3-B3
import type { EffectiveSetting, ScopedDefaults, ScopedSettingKey, ScopedSettingsRecord, SettingScope } from "../../../../packages/contracts/index.ts";

interface ProjectView { id: string; studioWorkspaceId: string; name: string; repositoryIds: string[]; revision: number; repositories: { id: string; name: string }[] }
interface ScopeRecord extends ScopedSettingsRecord { scope: string; id: string }
interface Effective { scope: { studioWorkspaceId: string; projectId?: string }; settings: Record<ScopedSettingKey, EffectiveSetting<any>> }

const SCOPE_WORDS: Record<SettingScope, string> = {
  task: "the task", repository: "a repository", project: "the project", workspace: "the workspace", installation: "this installation", seed: "Studio's default",
};
const KEYS: { key: ScopedSettingKey; label: string; hint: string }[] = [
  { key: "decompose", label: "Break requests into steps", hint: "Whether a new task is split into several steps by a model." },
  { key: "planningVariant", label: "Planning prompt", hint: "The variant of the planning prompt used when a task is broken into steps." },
  { key: "briefVariant", label: "Brief wording", hint: "The variant of the task brief an agent receives when a step starts." },
  { key: "rkp", label: "Study the existing code first", hint: "Repository knowledge (RKP) analysis before planning." },
  { key: "modelTiers", label: "Model tiers", hint: "The model each agent runs with at each tier. Empty means inherited; efforts are set in Settings → Agents." },
  // wave2-B2
  { key: "executionProfile", label: "Execution profile", hint: "The agent, integration and model connection new plans use. Profiles are set up in Settings → Agents." },
  // wave3-B4
  { key: "approvalTimeoutMinutes", label: "Permission requests expire after", hint: "Minutes an agent's permission request waits for an answer before Studio refuses it. Never longer than the attempt's own time limit." },
  // wave3-B3
  { key: "plannerRoute", label: "Planning route", hint: "Where a task broken into steps is planned: an installed agent on this machine, or a model connection's API with no tools." },
];
const LEVELS = ["low", "medium", "high"] as const;
const TIER_HARNESSES: [string, string][] = [["claude", "Claude Code"], ["codex", "Codex"], ["pi", "Pi"]];

const describe = (key: ScopedSettingKey, value: any): string => {
  if (key === "decompose") return value ? "Break into steps" : "Plan as one step";
  if (key === "planningVariant" || key === "briefVariant") return value ? `Variant “${value}”` : "The one in use";
  if (key === "rkp") return value ? (value.decisionModel || value.llm ? "Study the code, with models" : "Study the code (rules only)") : "Do not study the code";
  if (key === "executionProfile") return profileLabel(value); // wave2-B2
  if (key === "approvalTimeoutMinutes") return `${value} min`; // wave3-B4
  if (key === "plannerRoute") return describePlannerRoute(value); // wave3-B3
  return "Tier table";
};

/** A short status for one setting in one scope: Overridden here, Policy locked, or Inherited from a broader scope. */
function Status({ setting, scope, own }: { setting: EffectiveSetting<any>; scope: SettingScope; own: boolean }) {
  if (setting.lock && setting.lock.scope !== scope) {
    return <span className="row gap wrap"><Badge tone="attention">Policy locked</Badge><span className="dim">by {SCOPE_WORDS[setting.lock.scope]}: {setting.lock.reason}</span></span>;
  }
  if (own) {
    return <span className="row gap wrap"><Badge tone="done">Overridden</Badge>
      {setting.inherited && <span className="dim">Inherited value: {setting.key === "modelTiers" ? `from ${SCOPE_WORDS[setting.inherited.source]}` : `${describe(setting.key, setting.inherited.value)} from ${SCOPE_WORDS[setting.inherited.source]}`}</span>}
      {setting.lock && <Badge tone="neutral">Locked for narrower scopes</Badge>}</span>;
  }
  return <span className="row gap wrap"><Badge tone="neutral">Inherited</Badge><span className="dim">from {SCOPE_WORDS[setting.source]}</span></span>;
}

type Draft = Partial<Record<ScopedSettingKey, any>>;
const INHERIT = "__inherit";

/**
 * One scope's defaults (a project or the whole workspace) with where each value comes from. Saving names the revision the
 * page was loaded at; if someone saved in between, the server refuses and the page shows both versions to compare.
 */
function ScopeDefaults({ scope, id, title, lockable }: { scope: "project" | "workspace"; id: string; title: string; lockable?: boolean }) {
  const [record, error, reload] = useApi<ScopeRecord>(`/scopes/${scope}/${encodeURIComponent(id)}/settings`);
  const [effective, , reloadEffective] = useApi<Effective>(`/effective-settings?${scope === "project" ? "projectId" : "studioWorkspaceId"}=${encodeURIComponent(id)}`);
  const planningVariants = usePromptVariants("planning.decompose");
  const briefVariants = usePromptVariants("dispatch.task-brief");
  useExecutionProfiles(); // wave2-B2: profile names for the values shown
  const [draft, setDraft] = useState<Draft>({});
  const [locks, setLocks] = useState<Partial<Record<ScopedSettingKey, string>>>({});
  const [conflict, setConflict] = useState<ScopeRecord | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { busy, run } = useAction();
  const reset = (r: ScopeRecord) => {
    setDraft(Object.fromEntries(KEYS.map(({ key }) => [key, key in r.defaults && r.defaults[key] !== undefined ? structuredClone(r.defaults[key]) : INHERIT])));
    setLocks(Object.fromEntries(Object.entries(r.locks ?? {}).map(([key, lock]) => [key, lock!.reason])));
  };
  useEffect(() => { if (record) reset(record); }, [record]);
  if (error) return <ErrorBox error={error} />;
  if (!record || !effective) return <Loading />;

  const own = (key: ScopedSettingKey) => key in record.defaults && record.defaults[key] !== undefined;
  const changes = () => {
    const set: Partial<ScopedDefaults> = {}, clear: ScopedSettingKey[] = [];
    for (const { key } of KEYS) {
      const value = draft[key];
      if (value === INHERIT) { if (own(key)) clear.push(key); }
      else if (JSON.stringify(value) !== JSON.stringify(record.defaults[key])) (set as any)[key] = value;
    }
    const lock: Partial<Record<ScopedSettingKey, string>> = {}, unlock: ScopedSettingKey[] = [];
    for (const { key } of KEYS) {
      const before = record.locks?.[key]?.reason, after = locks[key];
      if (after && after !== before) lock[key] = after;
      if (!after && before) unlock.push(key);
    }
    return { set, clear, lock, unlock };
  };
  const pending = changes();
  const dirty = Object.keys(pending.set).length + pending.clear.length + Object.keys(pending.lock).length + pending.unlock.length > 0;
  const save = (revision: number) => run(`Save ${title.toLowerCase()}`, async () => {
    setProblem(null);
    try {
      return await api<ScopeRecord>(`/scopes/${scope}/${encodeURIComponent(id)}/settings`, { revision, ...pending }, "PUT");
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.body?.current) { setConflict(e.body.current); throw new Error("Someone else saved these defaults first"); }
      if (e instanceof ApiError && e.status === 423) setProblem(e.message);
      throw e;
    }
  }, () => { setConflict(null); void reload(); void reloadEffective(); });

  const control = (key: ScopedSettingKey) => {
    const value = draft[key];
    const locked = !!effective.settings[key].lock && effective.settings[key].lock!.scope !== scope;
    const label = KEYS.find(k => k.key === key)!.label;
    const set = (next: any) => setDraft({ ...draft, [key]: next });
    if (key === "decompose") return <select aria-label={label} disabled={locked} value={value === INHERIT ? INHERIT : value ? "on" : "off"} onChange={e => set(e.target.value === INHERIT ? INHERIT : e.target.value === "on")}>
      <option value={INHERIT}>Use inherited default</option><option value="on">Break into steps</option><option value="off">Plan as one step</option></select>;
    if (key === "planningVariant" || key === "briefVariant") {
      const names = key === "planningVariant" ? planningVariants : briefVariants;
      return <select aria-label={label} disabled={locked} value={value === INHERIT ? INHERIT : value} onChange={e => set(e.target.value)}>
        <option value={INHERIT}>Use inherited default</option>
        {[...new Set([...names, ...(value !== INHERIT ? [value] : [])])].map(name => <option key={name} value={name}>Variant “{name}”</option>)}
      </select>;
    }
    if (key === "executionProfile") return <ProfileSelect label={label} disabled={locked} value={value} inherit={INHERIT} onChange={set} />; // wave2-B2
    if (key === "approvalTimeoutMinutes") return <span className="row gap"><input type="number" aria-label={label} disabled={locked} min={1} max={1440} style={{ width: 110 }}
      placeholder={`${effective.settings.approvalTimeoutMinutes?.value ?? 30}`} value={value === INHERIT ? "" : value}
      onChange={e => set(e.target.value === "" ? INHERIT : Number(e.target.value))} /><span className="dim">minutes · empty inherits</span></span>; // wave3-B4
    if (key === "plannerRoute") return <PlannerRouteSelect label={`${title} planning route`} disabled={locked} value={value} inherit={INHERIT} onChange={set} />; // wave3-B3
    if (key === "rkp") return <select aria-label={label} disabled={locked} value={value === INHERIT ? INHERIT : value ? "rules" : "off"} onChange={e => set(e.target.value === INHERIT ? INHERIT : e.target.value === "rules" ? {} : null)}>
      <option value={INHERIT}>Use inherited default</option><option value="off">Do not study the code</option><option value="rules">Study the code (rules only)</option></select>;
    // model tiers: only the tiers this scope names; an empty field inherits
    const table = value === INHERIT ? {} : value ?? {};
    const inherited = (effective.settings.modelTiers.source === scope ? effective.settings.modelTiers.inherited?.value : effective.settings.modelTiers.value) ?? {};
    const setTier = (harness: string, level: string, model: string) => {
      const next = structuredClone(table);
      next[harness] = { ...next[harness], [level]: model ? { ...next[harness]?.[level], model } : undefined };
      if (!model) delete next[harness][level];
      if (!Object.keys(next[harness]).length) delete next[harness];
      set(Object.keys(next).length ? next : INHERIT);
    };
    return <div className="tbl-wrap"><table className="tbl tier-table">
      <thead><tr><th>Agent</th>{LEVELS.map(level => <th key={level}>{level[0].toUpperCase() + level.slice(1)}</th>)}</tr></thead>
      <tbody>{TIER_HARNESSES.map(([harness, name]) => <tr key={harness}><td><b>{name}</b></td>
        {LEVELS.map(level => <td key={level}><input aria-label={`${title} ${name} ${level} model`} disabled={locked}
          placeholder={inherited[harness]?.[level]?.model ?? "agent default"} value={table[harness]?.[level]?.model ?? ""} onChange={e => setTier(harness, level, e.target.value.trim())} /></td>)}
      </tr>)}</tbody>
    </table></div>;
  };

  return <Card title={title} extra={record.updatedBy ? <span className="dim">Revision {record.revision} · changed by {record.updatedBy}</span> : <span className="dim">Revision {record.revision}</span>}>
    <div className="stack">
      {conflict && <div className="warnbox stack" role="alert">
        <b>These defaults changed since you opened them.</b>
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>Setting</th><th>Saved now (revision {conflict.revision}{conflict.updatedBy ? `, by ${conflict.updatedBy}` : ""})</th><th>Yours</th></tr></thead>
          <tbody>{KEYS.filter(({ key }) => JSON.stringify(conflict.defaults[key] ?? INHERIT) !== JSON.stringify(draft[key] === INHERIT ? INHERIT : draft[key])).map(({ key, label }) =>
            <tr key={key}><td>{label}</td><td>{key in conflict.defaults ? describe(key, conflict.defaults[key]) : "Inherited"}</td><td>{draft[key] === INHERIT ? "Inherited" : describe(key, draft[key])}</td></tr>)}</tbody>
        </table></div>
        <div className="row gap"><Btn onClick={() => { setConflict(null); void reload(); void reloadEffective(); }}>Load the saved values</Btn>
          <Btn kind="primary" busy={!!busy} onClick={() => save(conflict.revision)}>Save mine over them</Btn></div>
      </div>}
      <ErrorBox error={problem} />
      {KEYS.map(({ key, label, hint }) => <div key={key} className="stack" style={{ gap: 6, paddingBottom: 10, borderBottom: "1px solid var(--line, transparent)" }}>
        <div className="row between wrap gap"><b>{label}</b><Status setting={effective.settings[key]} scope={scope} own={own(key)} /></div>
        <span className="dim">{hint}{key !== "modelTiers" && <> In effect: {describe(key, effective.settings[key].value)}.</>}</span>
        <div>{control(key)}</div>
        {lockable && <label className="chk"><input type="checkbox" checked={!!locks[key]} onChange={e => setLocks({ ...locks, [key]: e.target.checked ? locks[key] || "Set for every project" : "" })} />
          <span>Lock for every project {locks[key] !== undefined && locks[key] !== "" && <input aria-label={`${label} lock reason`} value={locks[key]} onChange={e => setLocks({ ...locks, [key]: e.target.value })} style={{ width: 260, marginLeft: 8 }} />}</span></label>}
      </div>)}
      <div className="row gap">
        <Btn kind="primary" disabled={!dirty} busy={busy === `Save ${title.toLowerCase()}`} onClick={() => save(record.revision)}>Save</Btn>
        <Btn kind="ghost" disabled={!dirty} onClick={() => reset(record)}>Undo changes</Btn>
      </div>
    </div>
  </Card>;
}

/** A project's name and its repositories in order. Saving is guarded by the project's revision, like its defaults. */
function ProjectMembers({ project, repositories, saved }: { project: ProjectView; repositories: { id: string; name: string }[]; saved: () => void }) {
  const [name, setName] = useState(project.name);
  const [members, setMembers] = useState(project.repositoryIds);
  const [adding, setAdding] = useState("");
  const [conflict, setConflict] = useState<ProjectView | null>(null);
  const { busy, run } = useAction();
  const nameOf = (id: string) => repositories.find(r => r.id === id)?.name ?? id;
  const move = (index: number, by: number) => { const next = [...members]; [next[index], next[index + by]] = [next[index + by], next[index]]; setMembers(next); };
  const dirty = name !== project.name || JSON.stringify(members) !== JSON.stringify(project.repositoryIds);
  const save = (revision: number) => run("Save project", async () => {
    try { return await api(`/projects/${project.id}`, { revision, name, repositoryIds: members }, "PUT"); }
    catch (e) { if (e instanceof ApiError && e.status === 409 && e.body?.current) setConflict(e.body.current); throw e; }
  }, () => { setConflict(null); saved(); });
  return <Card title="Repositories in this project">
    <div className="stack">
      {conflict && <div className="warnbox stack" role="alert">
        <b>This project changed since you opened it.</b>
        <span>Saved now: {conflict.name} · {conflict.repositoryIds.map(nameOf).join(", ") || "no repositories"}</span>
        <span>Yours: {name} · {members.map(nameOf).join(", ") || "no repositories"}</span>
        <div className="row gap"><Btn onClick={() => { setConflict(null); saved(); }}>Load the saved project</Btn>
          <Btn kind="primary" onClick={() => save(conflict.revision)}>Save mine over it</Btn></div>
      </div>}
      <Field label="Project name"><input aria-label="Project name" value={name} onChange={e => setName(e.target.value)} /></Field>
      <div className="list-box" role="list" aria-label="Project repositories">
        {!members.length && <span className="dim">No repositories yet.</span>}
        {members.map((id, index) => <div key={id} role="listitem" className="row between gap" style={{ padding: "4px 0" }}>
          <span><span className="dim">{index + 1}.</span> <b>{nameOf(id)}</b></span>
          <span className="row gap">
            <Btn small kind="ghost" disabled={index === 0} onClick={() => move(index, -1)} title={`Move ${nameOf(id)} up`}>↑</Btn>
            <Btn small kind="ghost" disabled={index === members.length - 1} onClick={() => move(index, 1)} title={`Move ${nameOf(id)} down`}>↓</Btn>
            <Btn small kind="ghost" onClick={() => setMembers(members.filter(m => m !== id))} title={`Remove ${nameOf(id)} from the project`}>Remove</Btn>
          </span>
        </div>)}
      </div>
      <div className="row gap">
        <select aria-label="Add a repository" value={adding} onChange={e => setAdding(e.target.value)} style={{ width: 260 }}>
          <option value="">Add a repository…</option>
          {repositories.filter(r => !members.includes(r.id)).map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        <Btn small disabled={!adding} onClick={() => { setMembers([...members, adding]); setAdding(""); }}>Add</Btn>
      </div>
      <div className="row gap">
        <Btn kind="primary" disabled={!dirty || !name.trim()} busy={busy === "Save project"} onClick={() => save(project.revision)}>Save</Btn>
        <Btn kind="ghost" disabled={!dirty} onClick={() => { setName(project.name); setMembers(project.repositoryIds); }}>Undo changes</Btn>
      </div>
    </div>
  </Card>;
}

/**
 * Settings → Projects and repositories. A project is a named, ordered set of repositories with defaults for the tasks made
 * in it. A setting comes from the task, then its repository, the project, the workspace, this installation, and finally
 * Studio's shipped default. The repository inspector stays below.
 */
export function Projects({ q, go }: { q: Record<string, string>; go: (to: string) => void }) {
  const [projects, error, reload] = useApi<ProjectView[]>("/projects");
  const [repositories] = useApi<{ id: string; name: string }[]>("/repositories");
  const [newName, setNewName] = useState("");
  const { busy, run } = useAction();
  const selected = projects?.find(p => p.id === q.project) ?? projects?.[0];
  const create = () => run("Create project", () => api<ProjectView>("/projects", { name: newName.trim() }),
    created => { setNewName(""); void reload(); go(`settings/projects?project=${created.id}`); });
  return <div className="stack">
    <Page title="Projects" subtitle="A project is a named set of repositories with defaults for the tasks made in it. Each setting comes from the task, then its repository, the project, the workspace, this installation, and last Studio's own default.">
      <ErrorBox error={error} />
      {!projects ? <Loading /> : <div className="stack">
        <Card title={plural(projects.length, "project")} extra={<span className="row gap">
          <input aria-label="New project name" placeholder="New project name" value={newName} onChange={e => setNewName(e.target.value)} style={{ width: 220 }} />
          <Btn small disabled={!newName.trim()} busy={busy === "Create project"} onClick={create}>Create project</Btn></span>}>
          <div className="list-rows">{projects.map(p => <div key={p.id} className="list-row">
            <span className="grow"><LinkBtn pressed={p.id === selected?.id} onClick={() => go(`settings/projects?project=${p.id}`)}><b>{p.name}</b></LinkBtn>
              <div className="muted">{p.repositories.map(r => r.name).join(" · ") || "No repositories"}</div></span>
            {p.id === selected?.id && <Badge tone="done">Selected</Badge>}
          </div>)}</div>
        </Card>
        {selected && <ProjectMembers key={`${selected.id}:${selected.revision}`} project={selected} repositories={repositories ?? []} saved={() => void reload()} />}
        {selected && <SkillProfile key={`skills:${selected.id}:${selected.revision}`} project={selected} /> /* wave2-B4 */}
        {selected && <ScopeDefaults key={`project:${selected.id}`} scope="project" id={selected.id} title={`Defaults for ${selected.name}`} />}
        {selected && <ScopeDefaults key={`workspace:${selected.studioWorkspaceId}`} scope="workspace" id={selected.studioWorkspaceId} title="Defaults for every project in this workspace" lockable />}
      </div>}
    </Page>
    <Repositories q={q} go={go} />
  </div>;
}
