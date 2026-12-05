import React, { useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { useAction, useApi } from "../hooks";
import { ago, Badge, Btn, Card, Disclosure, Empty, ErrorBox, Field, LinkBtn, Loading, Page, Table, Tabs } from "../ui";
import { lineDiff } from "../../../../packages/prompts/diff.ts";
import { CompareOnTask, TryIt, type PromptChoice } from "./PromptTrial";

/**
 * Settings → Prompts (docs/prompt-plan.md §4.1–4.2): the wording Studio sends to models, kept as templates. A person edits a
 * template, previews it against sample tasks, saves it as a new revision with a note, and activates it with a separate click.
 * Locked parts (reply formats and safety rules) are shown but cannot be changed here.
 */

export interface PromptVariable { name: string; type: "text" | "number" | "flag" | "list" | "section"; description: string; fields?: PromptVariable[] }
export interface PromptRevision { promptId: string; revision: number; body: string; params: Record<string, number | string>; digest: string; basedOn: number; note: string; author: string; createdAt: string; seedVersion: string }
export interface PromptDetail {
  id: string; description: string; usedIn: string; view: string; source: string;
  seed: { version: string; body: string; params: Record<string, number | string> };
  requiredPartials: string[]; partials: Record<string, { body: string; description: string; locked: boolean }>;
  active: number; activeRef: { digest: string }; stale: boolean; revisions: PromptRevision[]; variants: Record<string, number>;
  variables: PromptVariable[]; samples: { name: string; label: string }[]; paramBounds: Record<string, { min: number; max: number }>;
  limits: { bodyBytes: number; renderedBytes: number; noteChars: number };
  audit: { at: string; action: string; revision: number; actor: string; variant?: string }[];
  trial?: { timeoutMs: number };
}
interface PromptRow { id: string; description: string; usedIn: string; seedVersion: string; active: number; revisions: number; modified: boolean; stale: boolean; variants: Record<string, number> }

/** Plain names for the templates; the id stays visible for people who look for it in git. */
export const PROMPT_NAMES: Record<string, string> = {
  "planning.decompose": "Planning prompt",
  "planning.package-objective": "Step objective",
  "dispatch.task-brief": "Task brief",
  "dispatch.services-note": "Isolated services note",
  "dispatch.retry-note": "Retry note",
  "dispatch.launch-wrapper": "Launch message",
  "dispatch.codex-report-suffix": "Codex report request",
};
const USED_IN: Record<string, string> = { Planning: "When a request is split into steps", Dispatch: "When a step starts", Harness: "When an agent is started" };
const TYPE_WORDS: Record<PromptVariable["type"], string> = { text: "Text", number: "Number", flag: "Yes or no", list: "List", section: "Optional block" };

export const revisionLabel = (n: number) => n === 0 ? "Default" : `Revision ${n}`;
const stateOf = (p: { active: number; stale: boolean }) => p.stale ? "Stale" : p.active > 0 ? "Modified" : "Default";
const stateTone = (state: string) => state === "Stale" ? "attention" : state === "Modified" ? "done" : "neutral";

export function Prompts({ q, go }: { q: Record<string, string>; go: (to: string) => void }) {
  return q.id ? <PromptEditor id={q.id} go={go} /> : <PromptList go={go} />;
}

function PromptList({ go }: { go: (to: string) => void }) {
  const [rows, error] = useApi<PromptRow[]>("/prompts");
  if (error) return <ErrorBox error={error} />;
  if (!rows) return <Loading />;
  return <Page title="Prompts" subtitle="The wording Studio sends to coding agents and the planner. The defaults come with Studio; you can change the wording, try it, and switch back at any time. Parts that Studio depends on, such as reply formats and safety rules, stay locked.">
    <Card pad={false}>
      <Table rows={rows} onRow={row => go(`settings/prompts?id=${row.id}`)} cols={[
        { k: "id", h: "Prompt", r: row => <><LinkBtn onClick={() => go(`settings/prompts?id=${row.id}`)}><b>{PROMPT_NAMES[row.id] ?? row.id}</b></LinkBtn>
          <div className="dim">{row.description}</div><div className="mono dim" style={{ fontSize: 12 }}>{row.id}</div></> },
        { k: "usedIn", h: "Used", r: row => <span className="muted">{USED_IN[row.usedIn] ?? row.usedIn}</span>, w: "190px" },
        { k: "active", h: "In use", r: row => <>{revisionLabel(row.active)}{row.revisions > 1 && <div className="dim">{row.revisions - 1} saved</div>}</>, w: "120px" },
        { k: "variants", h: "Variants", r: row => Object.keys(row.variants).length ? <div className="row gap wrap">{Object.keys(row.variants).map(v => <span className="chip" key={v}>{v}</span>)}</div> : <span className="dim">—</span>, w: "160px" },
        { k: "state", h: "", r: row => <Badge tone={stateTone(stateOf(row))}>{stateOf(row)}</Badge>, w: "100px" },
      ]} />
    </Card>
    <p className="dim" style={{ marginTop: 12 }}><b>Modified</b> means a saved revision is in use instead of the default. <b>Stale</b> means the default has changed since that revision was written, so it may miss improvements: open it and compare.</p>
  </Page>;
}

/** Partials a body includes, in order of first use. */
const partialsIn = (body: string) => [...new Set([...body.matchAll(/\{\{>\s*([^\s}]+)\s*\}\}/g)].map(m => m[1]))];

type RightTab = "preview" | "variables" | "diff" | "history" | "try" | "compare";

function PromptEditor({ id, go }: { id: string; go: (to: string) => void }) {
  const [detail, error, reload] = useApi<PromptDetail>(`/prompts/${encodeURIComponent(id)}`);
  const [usage, , reloadUsage] = useApi<{ usage: Record<number, { plans: string[]; executions: string[] }> }>(`/prompts/${encodeURIComponent(id)}/usage`);
  const [base, setBase] = useState<number | null>(null);
  const [body, setBody] = useState("");
  const [params, setParams] = useState<Record<string, number | string>>({});
  const [note, setNote] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const [tab, setTab] = useState<RightTab>("preview");
  const [justSaved, setJustSaved] = useState<number | null>(null);
  const [compare, setCompare] = useState<{ a: PromptChoice; b: PromptChoice } | null>(null);
  const [exported, setExported] = useState<{ file: string; version: string } | null>(null);
  const { busy, run } = useAction();

  const baseRevision = detail?.revisions.find(r => r.revision === (base ?? detail.active));
  const load = (revision: PromptRevision) => { setBase(revision.revision); setBody(revision.body); setParams({ ...revision.params }); setProblems([]); };
  useEffect(() => { if (detail && base === null) load(detail.revisions.find(r => r.revision === detail.active)!); }, [detail]);
  const dirty = !!baseRevision && (body !== baseRevision.body || JSON.stringify(params) !== JSON.stringify(baseRevision.params));
  const draft: PromptChoice | null = dirty ? { kind: "draft", body, params } : null;

  if (error) return <Page title="Prompt"><ErrorBox error={error} /><p><a href="#/settings/prompts">Back to all prompts</a></p></Page>;
  if (!detail || !baseRevision) return <Loading />;

  const name = PROMPT_NAMES[id] ?? id;
  const state = stateOf(detail);
  const after = () => { void reload(); void reloadUsage(); };
  const save = () => run("Save revision", async () => {
    try { return await api<PromptRevision>(`/prompts/${encodeURIComponent(id)}/revisions`, { body, params, note: note.trim(), basedOn: baseRevision.revision }); }
    catch (e) { if (e instanceof ApiError && Array.isArray(e.body?.problems)) setProblems(e.body.problems); throw e; }
  }, saved => { setNote(""); setProblems([]); setJustSaved(saved.revision); setBase(saved.revision); after(); });
  const activate = (revision: number) => run(revision === 0 ? "Switch back to the default" : `Use revision ${revision}`,
    () => api(`/prompts/${encodeURIComponent(id)}/activate`, { revision }), () => { setJustSaved(null); after(); });
  const nameVariant = (revision: number, variant: string) => run("Name variant", () => api(`/prompts/${encodeURIComponent(id)}/variants/${encodeURIComponent(variant)}`, { revision }, "PUT"), after);
  const removeVariant = (variant: string) => run("Remove variant", () => api(`/prompts/${encodeURIComponent(id)}/variants/${encodeURIComponent(variant)}`, { revision: null }, "PUT"), after);
  const exportSeed = (revision: number) => run("Export as default", () => api<{ file: string; version: string }>(`/prompts/${encodeURIComponent(id)}/export`, { revision }), written => { setExported(written); after(); });
  const tabs: { id: RightTab; label: string }[] = [
    { id: "preview", label: "Preview" }, { id: "variables", label: "Variables" }, { id: "diff", label: "Changes" }, { id: "history", label: "History" },
    ...(id === "planning.decompose" ? [{ id: "try" as const, label: "Try it" }, { id: "compare" as const, label: "Compare" }] : []),
  ];
  const variantsOf = (revision: number) => Object.entries(detail.variants).filter(([, r]) => r === revision).map(([v]) => v);

  return <Page title={name} subtitle={<><b className="prompt-name">{name}</b> {detail.description} <span className="mono dim">{id}</span></>}
    actions={<><Badge tone={stateTone(state)}>{state}</Badge><a href="#/settings/prompts" className="btn ghost">← All prompts</a></>}>
    <div className="row gap wrap" style={{ marginBottom: 16 }}>
      <span>In use: <b>{revisionLabel(detail.active)}</b>{detail.active > 0 && <span className="dim"> · {detail.revisions.find(r => r.revision === detail.active)?.note}</span>}</span>
      {detail.active > 0 && <Btn small kind="ghost" busy={busy === "Switch back to the default"} onClick={() => activate(0)}>Switch back to the default</Btn>}
    </div>
    {detail.stale && <div className="warnbox" style={{ marginBottom: 16 }}>The default wording has changed (now version {detail.seed.version}) since the revision in use was written. Open <b>Changes</b> and compare it with the default, then save an updated revision or switch back.</div>}
    {justSaved !== null && detail.active !== justSaved && <div className="note row gap between wrap" style={{ marginBottom: 16 }}>
      <span>Saved as revision {justSaved}. It is not in use yet: new plans and steps keep using {revisionLabel(detail.active).toLowerCase()} until you switch.</span>
      <Btn kind="primary" busy={busy === `Use revision ${justSaved}`} onClick={() => activate(justSaved)}>Use revision {justSaved}</Btn>
    </div>}
    {exported && <div className="note" style={{ marginBottom: 16 }}>Written to <span className="mono">{exported.file}</span> as default version {exported.version}. Open a pull request with this file; the prompt snapshot tests will show what changed and need updating. Once it is merged and Studio restarts, switch this prompt back to the default.</div>}

    <div className="prompt-layout">
      <section className="stack prompt-edit" aria-label="Template">
        <div className="row between gap wrap">
          <h3 style={{ margin: 0 }}>Wording</h3>
          <span className="dim">Editing from {revisionLabel(baseRevision.revision).toLowerCase()}{dirty ? " · changed" : ""}</span>
        </div>
        <textarea aria-label="Template text" className="prompt-text" spellCheck={false} value={body} onChange={e => { setBody(e.target.value); setJustSaved(null); }} />
        <LockedParts body={body} detail={detail} />
        {Object.keys(params).length > 0 && <div className="grid g2">{Object.entries(params).map(([key, value]) => {
          const bounds = detail.paramBounds[key];
          return <Field key={key} label={PARAM_LABELS[key] ?? key} hint={bounds ? `From ${bounds.min} to ${bounds.max}.` : undefined}>
            <input aria-label={PARAM_LABELS[key] ?? key} type={typeof value === "number" ? "number" : "text"} value={value}
              onChange={e => setParams({ ...params, [key]: typeof value === "number" ? Number(e.target.value) : e.target.value })} /></Field>;
        })}</div>}
        {problems.length > 0 && <div className="errbox" role="alert"><b>Not saved.</b><ul className="plain-list">{problems.map(p => <li key={p}>{p}</li>)}</ul></div>}
        <Field label="What changed and why" hint="Required. Shown in the history next to this revision.">
          <input aria-label="What changed and why" value={note} maxLength={detail.limits.noteChars} onChange={e => setNote(e.target.value)} placeholder="For example: ask for smaller steps" />
        </Field>
        <div className="row gap wrap">
          <Btn kind="primary" disabled={!dirty || !note.trim()} busy={busy === "Save revision"} onClick={save}>Save as a new revision</Btn>
          <Btn kind="ghost" disabled={!dirty} onClick={() => load(baseRevision)}>Undo changes</Btn>
          <span className="dim">Saving does not put it in use.</span>
        </div>
      </section>

      <section className="prompt-side" aria-label="Preview and history">
        <Tabs value={tab} onChange={t => setTab(t as RightTab)} tabs={tabs} />
        {tab === "preview" && <Preview id={id} detail={detail} body={body} params={params} dirty={dirty} base={baseRevision.revision} />}
        {tab === "variables" && <Variables id={id} detail={detail} />}
        {tab === "diff" && <Changes detail={detail} body={body} params={params} current={baseRevision.revision} />}
        {tab === "history" && <History detail={detail} usage={usage?.usage ?? {}} busy={busy} variantsOf={variantsOf}
          open={r => { load(r); setTab("preview"); }} activate={activate} nameVariant={nameVariant} removeVariant={removeVariant} exportSeed={exportSeed}
          compare={(a, b) => { if (id === "planning.decompose") { setCompare({ a: { kind: "revision", revision: a }, b: { kind: "revision", revision: b } }); setTab("compare"); } else { load(detail.revisions.find(r => r.revision === b)!); setTab("diff"); } }} />}
        {tab === "try" && <TryIt detail={detail} draft={draft} current={baseRevision.revision} />}
        {tab === "compare" && <CompareOnTask detail={detail} draft={draft} initial={compare} />}
      </section>
    </div>
  </Page>;
}

const PARAM_LABELS: Record<string, string> = {
  pathLimitSingle: "Files listed for one repository",
  pathLimitMulti: "Files listed per repository when there are several",
};

/** The locked parts the wording includes, as read-only chips; each opens to show its text. */
function LockedParts({ body, detail }: { body: string; detail: PromptDetail }) {
  const used = partialsIn(body);
  const missing = detail.requiredPartials.filter(p => !used.includes(p));
  if (!used.length && !missing.length) return null;
  return <div className="stack" style={{ gap: 8 }}>
    <div className="dim">Locked parts. A line such as <span className="mono">{`{{> ${used[0] ?? missing[0]}}}`}</span> puts in text Studio depends on. Move the line if you like; its text cannot be changed here.</div>
    <div className="row gap wrap">{used.map(name => {
      const part = detail.partials[name];
      return <details key={name} className="locked-part">
        <summary className="chip" title={part?.description}>🔒 {name}{detail.requiredPartials.includes(name) ? "" : " (optional)"}</summary>
        {part ? <><p className="dim" style={{ margin: "8px 0" }}>{part.description}</p><pre className="code" style={{ maxHeight: 260 }}>{part.body}</pre></>
          : <p className="dim">Text not shown: this part is not used by any saved revision yet.</p>}
      </details>;
    })}</div>
    {missing.length > 0 && <div className="warnbox">Put these locked parts back before saving: {missing.map(m => <span key={m} className="mono">{`{{> ${m}}}`} </span>)}</div>}
  </div>;
}

type Context = { kind: "sample"; name: string } | { kind: "task"; id: string } | { kind: "run"; id: string };

/** The rendered prompt for a sample task or a real one, refreshed as the wording changes. Nothing is saved and no model is called. */
function Preview({ id, detail, body, params, dirty, base }: { id: string; detail: PromptDetail; body: string; params: Record<string, number | string>; dirty: boolean; base: number }) {
  const [context, setContext] = useState<Context>({ kind: "sample", name: detail.samples[0]?.name ?? "" });
  const [result, setResult] = useState<{ text: string | null; bytes?: number; context?: string; problems: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const realKind = id === "planning.decompose" ? "task" : id === "dispatch.task-brief" ? "run" : null;
  const [tasks] = useApi<{ id: string; title: string; decompose?: boolean }[]>(realKind === "task" ? "/initiatives" : null);
  const [runs] = useApi<{ executionId: string; workPackageId: string; startedAt: string; state: string }[]>(realKind === "run" ? "/executions" : null);
  useEffect(() => {
    const mine = ++seq.current;
    setLoading(true);
    const timer = setTimeout(() => {
      const where = context.kind === "sample" ? { sample: context.name } : context.kind === "task" ? { initiativeId: context.id } : { executionId: context.id };
      if ((context.kind === "task" || context.kind === "run") && !context.id) { setLoading(false); setResult(null); return; }
      api(`/prompts/${encodeURIComponent(id)}/render`, { ...(dirty ? { body, params } : { revision: base }), ...where })
        .then(r => { if (mine === seq.current) { setResult(r); setError(null); } }, e => { if (mine === seq.current) setError(e.message); })
        .finally(() => { if (mine === seq.current) setLoading(false); });
    }, 350);
    return () => clearTimeout(timer);
  }, [id, body, JSON.stringify(params), dirty, base, JSON.stringify(context)]);
  const value = context.kind === "sample" ? `sample:${context.name}` : `${context.kind}:`;
  return <div className="stack" style={{ gap: 12 }}>
    <div className="row gap wrap">
      <Field label="Render it for"><select aria-label="Render it for" value={value} onChange={e => {
        const [kind, name] = e.target.value.split(/:(.*)/);
        setContext(kind === "sample" ? { kind: "sample", name } : { kind: kind as "task" | "run", id: "" });
      }}>
        {detail.samples.map(s => <option key={s.name} value={`sample:${s.name}`}>{s.label}</option>)}
        {realKind === "task" && <option value="task:">From a real task…</option>}
        {realKind === "run" && <option value="run:">From a real step run…</option>}
      </select></Field>
      {context.kind === "task" && <Field label="Task"><select aria-label="Task to render for" value={context.id} onChange={e => setContext({ kind: "task", id: e.target.value })}>
        <option value="">Choose a task</option>{(tasks ?? []).map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
      </select></Field>}
      {context.kind === "run" && <Field label="Step run"><select aria-label="Step run to render for" value={context.id} onChange={e => setContext({ kind: "run", id: e.target.value })}>
        <option value="">Choose a run</option>{(runs ?? []).map(r => <option key={r.executionId} value={r.executionId}>{r.workPackageId} · {ago(r.startedAt)} · {r.state}</option>)}
      </select></Field>}
    </div>
    {context.kind === "task" && <p className="dim" style={{ margin: 0 }}>Uses the task's repositories as they are now, the way a new plan would.</p>}
    {error && <div className="errbox">{error}</div>}
    {result?.problems?.length ? <div className="warnbox" role="status"><b>This wording could not be saved yet:</b><ul className="plain-list">{result.problems.map(p => <li key={p}>{p}</li>)}</ul></div> : null}
    {result && result.text !== null && <>
      <div className="row between dim"><span>{dirty ? "Your unsaved wording" : revisionLabel(base)} · {result.context}</span><span>{loading ? "Updating…" : `${((result.bytes ?? 0) / 1024).toFixed(1)} KiB`}</span></div>
      <pre className="code prompt-preview" aria-label="Rendered prompt">{result.text || "(empty for this sample)"}</pre>
    </>}
    {!result && !error && <Empty>{loading ? "Rendering…" : "Choose what to render it for."}</Empty>}
  </div>;
}

/** Every value the wording can use, with its type and its value in a sample. */
function Variables({ id, detail }: { id: string; detail: PromptDetail }) {
  const [sample, setSample] = useState(detail.samples[0]?.name ?? "");
  const [view, setView] = useState<any>(null);
  useEffect(() => { api(`/prompts/${encodeURIComponent(id)}/render`, { sample }).then(r => setView(r.view), () => setView(null)); }, [id, sample]);
  const rows = (vars: PromptVariable[], scope: any, depth: number): React.ReactNode[] => vars.flatMap(v => {
    const value = scope?.[v.name];
    const first = Array.isArray(value) ? value[0] : value && typeof value === "object" ? value : undefined;
    return [<tr key={`${depth}-${v.name}`}>
      <td><span className="mono" style={{ paddingLeft: depth * 16 }}>{v.type === "list" || v.type === "section" ? `{{#${v.name}}}` : `{{${v.name}}}`}</span></td>
      <td className="nowrap">{TYPE_WORDS[v.type]}</td><td>{v.description}</td><td className="mono dim">{example(value)}</td>
    </tr>, ...(v.fields ? rows(v.fields, first, depth + 1) : [])];
  });
  return <div className="stack" style={{ gap: 12 }}>
    <p className="muted" style={{ margin: 0 }}>Values Studio fills in. Text in <span className="mono">{"{{name}}"}</span> prints a value; <span className="mono">{"{{#name}}…{{/name}}"}</span> repeats for a list or shows only when set; <span className="mono">{"{{^name}}…{{/name}}"}</span> shows when it is not set.</p>
    <Field label="Example values from"><select aria-label="Example values from" value={sample} onChange={e => setSample(e.target.value)}>
      {detail.samples.map(s => <option key={s.name} value={s.name}>{s.label}</option>)}</select></Field>
    <div className="tbl-wrap"><table className="tbl"><thead><tr><th>Name</th><th>Type</th><th>Meaning</th><th>Example</th></tr></thead>
      <tbody>{rows(detail.variables, view, 0)}</tbody></table></div>
  </div>;
}

function example(value: unknown): string {
  if (value === undefined || value === null || value === "") return "not set here";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (Array.isArray(value)) return `${value.length} item${value.length === 1 ? "" : "s"}`;
  if (typeof value === "object") return "present";
  const text = String(value);
  return text.length > 60 ? text.slice(0, 57) + "…" : text;
}

/** The wording being edited, line by line, against the revision in use, the default or any other revision. */
function Changes({ detail, body, params, current }: { detail: PromptDetail; body: string; params: Record<string, number | string>; current: number }) {
  const [against, setAgainst] = useState<number>(current === detail.active ? 0 : detail.active);
  const from = detail.revisions.find(r => r.revision === against) ?? detail.revisions[0];
  const lines = useMemo(() => lineDiff(from.body, body), [from.body, body]);
  const changed = lines.filter(l => l.op !== " ").length;
  return <div className="stack" style={{ gap: 12 }}>
    <Field label="Compare the wording in the editor with"><select aria-label="Compare with" value={against} onChange={e => setAgainst(Number(e.target.value))}>
      {detail.revisions.map(r => <option key={r.revision} value={r.revision}>{revisionLabel(r.revision)}{r.revision === detail.active ? " (in use)" : ""}{r.revision ? ` · ${r.note}` : ""}</option>)}
    </select></Field>
    {JSON.stringify(from.params) !== JSON.stringify(params) && <div className="note">Settings: {Object.entries(params).map(([k, v]) => `${PARAM_LABELS[k] ?? k} ${from.params[k]} → ${v}`).join("; ")}</div>}
    {changed === 0 ? <Empty>The wording is the same as {revisionLabel(from.revision).toLowerCase()}.</Empty>
      : <pre className="code prompt-preview" aria-label="Changes">{lines.map((l, i) => <div key={i} className={l.op === "+" ? "diff-add" : l.op === "-" ? "diff-del" : undefined}>{l.op}{l.line || " "}</div>)}</pre>}
  </div>;
}

function History({ detail, usage, busy, variantsOf, open, activate, nameVariant, removeVariant, exportSeed, compare }: {
  detail: PromptDetail; usage: Record<number, { plans: string[]; executions: string[] }>; busy: string | null; variantsOf: (r: number) => string[];
  open: (r: PromptRevision) => void; activate: (r: number) => void; nameVariant: (r: number, v: string) => void; removeVariant: (v: string) => void;
  exportSeed: (r: number) => void; compare: (a: number, b: number) => void;
}) {
  const [picked, setPicked] = useState<number[]>([]);
  const [naming, setNaming] = useState<number | null>(null);
  const [variant, setVariant] = useState("");
  const rows = [...detail.revisions].reverse();
  const toggle = (n: number) => setPicked(p => p.includes(n) ? p.filter(x => x !== n) : [...p.slice(-1), n]);
  const uses = (n: number) => { const u = usage[n]; return u ? `${u.plans.length} plan${u.plans.length === 1 ? "" : "s"} · ${u.executions.length} run${u.executions.length === 1 ? "" : "s"}` : "not used yet"; };
  return <div className="stack" style={{ gap: 12 }}>
    <div className="row gap wrap between">
      <span className="dim">Every save is kept. Pick two to compare them{detail.id === "planning.decompose" ? " on a task" : ""}.</span>
      <Btn small disabled={picked.length !== 2} onClick={() => compare(Math.min(...picked), Math.max(...picked))}>{detail.id === "planning.decompose" ? "Compare on a task…" : "Compare the two"}</Btn>
    </div>
    <div className="list-rows flush">{rows.map(r => {
      const names = variantsOf(r.revision);
      return <div key={r.revision} className="list-row prompt-rev">
        <input type="checkbox" aria-label={`Pick ${revisionLabel(r.revision)} to compare`} checked={picked.includes(r.revision)} onChange={() => toggle(r.revision)} />
        <div className="grow">
          <div className="row gap wrap"><b>{revisionLabel(r.revision)}</b>
            {r.revision === detail.active && <Badge tone="done">In use</Badge>}
            {names.map(v => <span key={v} className="chip">{v} <button className="linkish" aria-label={`Remove the name ${v}`} onClick={() => removeVariant(v)}>×</button></span>)}
          </div>
          <div className="muted">{r.revision === 0 ? `Comes with Studio (version ${r.seedVersion}, ${detail.source})` : r.note}</div>
          <div className="dim">{r.revision === 0 ? "" : `${r.author} · ${ago(r.createdAt)} · from ${revisionLabel(r.basedOn).toLowerCase()} · `}{uses(r.revision)}</div>
          <div className="row gap wrap" style={{ marginTop: 8 }}>
            <Btn small kind="ghost" onClick={() => open(r)}>Edit from here</Btn>
            {r.revision !== detail.active && <Btn small busy={busy === (r.revision === 0 ? "Switch back to the default" : `Use revision ${r.revision}`)} onClick={() => activate(r.revision)}>{r.revision === 0 ? "Switch back" : "Use this"}</Btn>}
            <Btn small kind="ghost" title="A variant can be picked when planning or starting a step, without putting it in use everywhere" onClick={() => setNaming(r.revision)}>Name as variant</Btn>
            {r.revision > 0 && <Btn small kind="ghost" busy={busy === "Export as default"} title="Writes this wording into registries/prompts in the Studio checkout, for a pull request" onClick={() => {
              if (confirm(`Write revision ${r.revision} into registries/prompts/${detail.id}.md as the new default? The file changes in the Studio checkout; nothing changes for running work.`)) exportSeed(r.revision);
            }}>Export as default</Btn>}
          </div>
          {naming === r.revision && <div className="row gap" style={{ marginTop: 8 }}>
            <input aria-label="Variant name" placeholder="for example terse" value={variant} onChange={e => setVariant(e.target.value.toLowerCase())} style={{ maxWidth: 220 }} />
            <Btn small kind="primary" disabled={!/^[a-z0-9][a-z0-9-]{0,39}$/.test(variant)} busy={busy === "Name variant"} onClick={() => { nameVariant(r.revision, variant); setNaming(null); setVariant(""); }}>Name it</Btn>
            <Btn small kind="ghost" onClick={() => setNaming(null)}>Cancel</Btn>
          </div>}
        </div>
      </div>;
    })}</div>
    {detail.audit.length > 0 && <Disclosure summary={`Activity (${detail.audit.length})`}>
      <ul className="plain-list">{[...detail.audit].reverse().slice(0, 30).map((a, i) => <li key={i} className="muted">{ago(a.at)} · {a.actor} · {AUDIT_WORDS[a.action] ?? a.action} {a.variant ? `“${a.variant}” ` : ""}{a.revision >= 0 ? revisionLabel(a.revision).toLowerCase() : ""}</li>)}</ul>
    </Disclosure>}
  </div>;
}
const AUDIT_WORDS: Record<string, string> = { save: "saved", activate: "put in use", revert: "switched back to", variant: "named", export: "exported as the default" };
