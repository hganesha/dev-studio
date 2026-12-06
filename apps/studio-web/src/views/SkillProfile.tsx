import React, { useEffect, useState } from "react";
import { api, ApiError } from "../api";
import { useAction, useApi } from "../hooks";
import { Badge, Btn, Card, ErrorBox, Loading } from "../ui";
import type { EffectiveSetting, ScopedSettingsRecord, SkillBindingPolicy, SkillProfileEntry } from "../../../../packages/contracts/index.ts";

/**
 * wave2-B4: a project's skill profile (docs/harness-skills-catalog.md §3). An ordered list of domain skills that every
 * change step in the project locks after its workflow skill, with an optional binding policy for bundled skills. A
 * repository of the project can have its own profile, which replaces the project's for that repository. The scanner's
 * facts suggest a starting profile; nothing is saved until the person saves.
 */
interface CatalogEntry { skill: { id: string; version: string; description: string; bundle?: string }; kind: "workflow" | "domain"; bundle: { id: string } | null }
interface Suggestion { entries: SkillProfileEntry[]; reasons: { skill: string; repository: string; why: string; path?: string }[]; notScanned: { id: string; name: string }[] }
interface ScopeRecord extends ScopedSettingsRecord { scope: string; id: string }

const POLICY_LABELS: Record<SkillBindingPolicy | "", string> = {
  "": "Bundle default", "brief-fallback-allowed": "Allow task brief", "native-required": "Require native",
};
const same = (a: SkillProfileEntry[] | null, b: SkillProfileEntry[] | null) => JSON.stringify(a?.length ? a : null) === JSON.stringify(b?.length ? b : null);

export function SkillProfile({ project }: { project: { id: string; name: string; repositoryIds: string[]; repositories: { id: string; name: string }[] } }) {
  const [target, setTarget] = useState<string>("project");
  const scope = target === "project" ? "project" : "repository";
  const scopeId = target === "project" ? project.id : target;
  const [record, error, reload] = useApi<ScopeRecord>(`/scopes/${scope}/${encodeURIComponent(scopeId)}/settings`);
  const [effective, , reloadEffective] = useApi<{ settings: { skillProfile?: EffectiveSetting<SkillProfileEntry[] | null> } }>(
    `/effective-settings?projectId=${encodeURIComponent(project.id)}${target === "project" ? "" : `&repositoryId=${encodeURIComponent(target)}`}`);
  const [catalog] = useApi<{ skills: CatalogEntry[] }>("/skills");
  const [suggestion] = useApi<Suggestion>(`/projects/${encodeURIComponent(project.id)}/skill-profile/suggestion${target === "project" ? "" : `?repositoryId=${encodeURIComponent(target)}`}`);
  const [draft, setDraft] = useState<SkillProfileEntry[] | null>(null);
  const [adding, setAdding] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const { busy, run } = useAction();
  const saved = record?.defaults.skillProfile ?? null;
  useEffect(() => { if (record) setDraft(record.defaults.skillProfile ? structuredClone(record.defaults.skillProfile) : null); }, [record]);

  const setting = effective?.settings.skillProfile;
  const lockedElsewhere = !!setting?.lock && !(setting.lock.scope === scope && setting.lock.scopeId === scopeId);
  const nameOf = (id: string) => project.repositories.find(r => r.id === id)?.name ?? id;
  const skills = (catalog?.skills ?? []).filter(e => e.kind === "domain" && !e.skill.id.startsWith("fixture."));
  const bundled = (id: string) => !!skills.find(e => e.skill.id === id)?.bundle;
  const list = draft ?? [];
  const dirty = !same(draft, saved);
  const edit = (next: SkillProfileEntry[]) => setDraft(next);
  const move = (index: number, by: number) => { const next = [...list]; [next[index], next[index + by]] = [next[index + by], next[index]]; edit(next); };
  const save = () => run("Save skill profile", async () => {
    setProblem(null);
    const body = draft && draft.length ? { revision: record!.revision, set: { skillProfile: draft } } : { revision: record!.revision, clear: ["skillProfile"] };
    try { return await api<ScopeRecord>(`/scopes/${scope}/${encodeURIComponent(scopeId)}/settings`, body, "PUT"); }
    catch (e) {
      if (e instanceof ApiError && e.status === 409) setProblem("Someone saved this profile since you opened it. Load the saved profile and make your change again.");
      else if (e instanceof ApiError) setProblem(e.message);
      throw e;
    }
  }, () => { void reload(); void reloadEffective(); });

  const inheritedNote = () => {
    if (!setting) return null;
    if (setting.lock && lockedElsewhere) return <span className="row gap wrap"><Badge tone="attention">Policy locked</Badge><span className="dim">by the {setting.lock.scope}: {setting.lock.reason}</span></span>;
    if (saved) return <span className="row gap wrap"><Badge tone="done">Set here</Badge>{target !== "project" && <span className="dim">Replaces the project's profile for {nameOf(target)}.</span>}</span>;
    if (setting.value?.length) return <span className="row gap wrap"><Badge tone="neutral">Inherited</Badge><span className="dim">from the {setting.source}: {setting.value.map(e => e.skill).join(" → ")}</span></span>;
    return <span className="dim">No skill profile. Steps lock only the skills their workflow needs.</span>;
  };

  return <Card title="Skill profile" extra={record && <span className="dim">Revision {record.revision}</span>}>
    <div className="stack">
      <span className="dim">Change steps in this project lock these skills, in this order, after the skills their workflow needs. An approver can drop or reorder them on each step before approving the plan. Review and audit steps do not use the profile.</span>
      <label className="row gap"><span>Profile for</span>
        <select aria-label="Skill profile for" value={target} onChange={e => { setTarget(e.target.value); setProblem(null); setAdding(""); }} style={{ width: 260 }}>
          <option value="project">The whole project</option>
          {project.repositoryIds.map(id => <option key={id} value={id}>{nameOf(id)} only</option>)}
        </select></label>
      <ErrorBox error={error} />
      {!record || !effective ? <Loading /> : <>
        <div>{inheritedNote()}</div>
        <div className="list-box" role="list" aria-label="Profile skills">
          {!list.length && <span className="dim">{target === "project" ? "No skills in this profile." : "No profile of its own; it uses the project's."}</span>}
          {list.map((entry, index) => <div key={entry.skill} role="listitem" className="row between gap wrap" style={{ padding: "4px 0" }}>
            <span><span className="dim">{index + 1}.</span> <span className="mono">{entry.skill}</span>
              {!skills.some(e => e.skill.id === entry.skill) && catalog && <span className="dim"> · no longer registered; planning skips it</span>}</span>
            <span className="row gap">
              {bundled(entry.skill) && <select aria-label={`Binding policy for ${entry.skill}`} disabled={lockedElsewhere} value={entry.bindingPolicy ?? ""}
                onChange={e => edit(list.map((x, i) => i === index ? { skill: x.skill, ...(e.target.value && { bindingPolicy: e.target.value as SkillBindingPolicy }) } : x))}>
                {(Object.keys(POLICY_LABELS) as (SkillBindingPolicy | "")[]).map(p => <option key={p} value={p}>{POLICY_LABELS[p]}</option>)}
              </select>}
              <Btn small kind="ghost" disabled={lockedElsewhere || index === 0} onClick={() => move(index, -1)} title={`Move ${entry.skill} up`}>↑</Btn>
              <Btn small kind="ghost" disabled={lockedElsewhere || index === list.length - 1} onClick={() => move(index, 1)} title={`Move ${entry.skill} down`}>↓</Btn>
              <Btn small kind="ghost" disabled={lockedElsewhere} onClick={() => edit(list.filter((_, i) => i !== index))} title={`Remove ${entry.skill} from the profile`}>Remove</Btn>
            </span>
          </div>)}
        </div>
        <div className="row gap wrap">
          <select aria-label="Add a skill to the profile" value={adding} disabled={lockedElsewhere} onChange={e => setAdding(e.target.value)} style={{ width: 320 }}>
            <option value="">Add a skill…</option>
            {skills.filter(e => !list.some(x => x.skill === e.skill.id)).map(e => <option key={e.skill.id} value={e.skill.id}>{e.skill.id}{e.bundle ? "" : " (brief only)"}</option>)}
          </select>
          <Btn small disabled={!adding} onClick={() => { edit([...list, { skill: adding }]); setAdding(""); }}>Add</Btn>
        </div>
        {suggestion && (suggestion.entries.length > 0 || suggestion.notScanned.length > 0) && <div className="stack" style={{ gap: 4 }} aria-label="Suggested skill profile">
          <b>Suggested from the repository scan</b>
          {suggestion.entries.length ? <ul style={{ margin: 0, paddingLeft: 18 }}>{suggestion.entries.map(e => <li key={e.skill}><span className="mono">{e.skill}</span>
            <span className="dim"> · {suggestion.reasons.filter(r => r.skill === e.skill).map(r => `${r.repository}: ${r.why}${r.path ? ` in ${r.path}` : ""}`).join("; ")}</span></li>)}</ul>
            : <span className="dim">The scan found nothing that points to a skill.</span>}
          {suggestion.notScanned.length > 0 && <span className="dim">Not scanned yet: {suggestion.notScanned.map(r => r.name).join(", ")}. Inspect a repository to include it.</span>}
          {suggestion.entries.length > 0 && <div><Btn small disabled={lockedElsewhere || same(suggestion.entries, list)} onClick={() => edit(structuredClone(suggestion.entries))}>Use the suggestion</Btn></div>}
        </div>}
        <ErrorBox error={problem} />
        <div className="row gap">
          <Btn kind="primary" disabled={!dirty || lockedElsewhere} busy={busy === "Save skill profile"} onClick={save}>Save</Btn>
          <Btn kind="ghost" disabled={!dirty} onClick={() => { setDraft(saved ? structuredClone(saved) : null); setProblem(null); }}>Undo changes</Btn>
          {problem && <Btn kind="ghost" onClick={() => { setProblem(null); void reload(); void reloadEffective(); }}>Load the saved profile</Btn>}
        </div>
      </>}
    </div>
  </Card>;
}
