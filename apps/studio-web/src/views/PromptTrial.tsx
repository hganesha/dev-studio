import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useApi } from "../hooks";
import { Btn, Disclosure, Empty, Field, Verdict } from "../ui";
import type { PromptDetail } from "./Prompts";

/**
 * Trying the planning prompt on a real task without making a plan (docs/prompt-plan.md §4.3), and comparing two versions of
 * it side by side, several times each (§4.4). Every trial sends the prompt to a model, so each run is an explicit click.
 */

export type PromptChoice = { kind: "draft"; body: string; params: Record<string, number | string> } | { kind: "revision"; revision: number } | { kind: "variant"; variant: string };
interface TrialPackage { metadata: { id: string }; spec: { title: string; objective: string; scope: { writable: string[] }; dependencies: { package: string }[]; repositories: { id: string }[] } }
export interface Trial {
  ok: boolean; reason?: string; failure?: "rejected" | "model" | "not-split"; prompt: string | null; reply: string | null; via: string | null;
  packages: TrialPackage[]; layers: string[][]; decisions: string[]; durationMs: number; revision: number;
}

const AGENTS = [["", "Automatic"], ["pi", "Pi"], ["claude", "Claude Code"], ["codex", "Codex"]];
const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));
const choiceBody = (c: PromptChoice) => c.kind === "draft" ? { body: c.body, params: c.params } : c.kind === "revision" ? { revision: c.revision } : { variant: c.variant };
const encode = (c: PromptChoice) => c.kind === "draft" ? "draft" : c.kind === "revision" ? `rev:${c.revision}` : `var:${c.variant}`;
const decode = (value: string, draft: PromptChoice | null): PromptChoice =>
  value === "draft" && draft ? draft : value.startsWith("var:") ? { kind: "variant", variant: value.slice(4) } : { kind: "revision", revision: Number(value.slice(4)) || 0 };
export const choiceLabel = (c: PromptChoice) => c.kind === "draft" ? "Your unsaved wording" : c.kind === "variant" ? `Variant “${c.variant}”` : c.revision === 0 ? "Default" : `Revision ${c.revision}`;

/** What to try: the unsaved wording, a saved revision or a named variant. */
function ChoiceSelect({ label, detail, draft, value, onChange }: { label: string; detail: PromptDetail; draft: PromptChoice | null; value: PromptChoice; onChange: (c: PromptChoice) => void }) {
  return <Field label={label}><select aria-label={label} value={encode(value)} onChange={e => onChange(decode(e.target.value, draft))}>
    {draft && <option value="draft">Your unsaved wording</option>}
    {[...detail.revisions].reverse().map(r => <option key={r.revision} value={`rev:${r.revision}`}>{r.revision === 0 ? "Default" : `Revision ${r.revision}`}{r.revision === detail.active ? " (in use)" : ""}{r.revision ? ` · ${r.note.slice(0, 50)}` : ""}</option>)}
    {Object.entries(detail.variants).map(([v, r]) => <option key={v} value={`var:${v}`}>Variant “{v}” (revision {r})</option>)}
  </select></Field>;
}

function TaskAndAgent({ task, setTask, agent, setAgent }: { task: string; setTask: (v: string) => void; agent: string; setAgent: (v: string) => void }) {
  const [tasks] = useApi<{ id: string; title: string }[]>("/initiatives");
  return <div className="grid g2">
    <Field label="Task" hint="Its repositories are read as they are now. The task itself does not change.">
      <select aria-label="Task to try it on" value={task} onChange={e => setTask(e.target.value)}>
        <option value="">Choose a task</option>{(tasks ?? []).map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
      </select></Field>
    <Field label="Agent that plans"><select aria-label="Agent that plans" value={agent} onChange={e => setAgent(e.target.value)}>
      {AGENTS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></Field>
  </div>;
}

const runTrial = (choice: PromptChoice, initiativeId: string, harness: string) =>
  api<Trial>("/prompts/planning.decompose/trial", { initiativeId, harness: harness || undefined, ...choiceBody(choice) });

/** One sentence on how a trial went. */
export function TrialVerdict({ trial }: { trial: Trial }) {
  const steps = `${trial.packages.length} step${trial.packages.length === 1 ? "" : "s"} in ${trial.layers.length} layer${trial.layers.length === 1 ? "" : "s"}`;
  if (trial.ok) return <Verdict tone="done">The reply passed the checks: {steps}{trial.via ? `, planned by ${trial.via}` : ""} in {Math.round(trial.durationMs / 1000)} s. No plan was made.</Verdict>;
  const why = trial.failure === "rejected" ? "The reply was rejected" : trial.failure === "not-split" ? "This task is not split into steps" : "No usable reply came back";
  return <Verdict tone="attention">{why}: {trial.reason}</Verdict>;
}

function TrialLayers({ trial }: { trial: Trial }) {
  const byId = Object.fromEntries(trial.packages.map(p => [p.metadata.id, p]));
  if (!trial.packages.length) return null;
  return <div className="canvas">{trial.layers.map((layer, i) => <div className="lane" key={i}>
    <div className="lane-h"><span>Layer {i + 1}</span><span>{layer.length} step{layer.length === 1 ? "" : "s"}</span></div>
    {layer.map(id => { const p = byId[id]; return p && <div className="wp" key={id} style={{ cursor: "default" }}>
      <div className="wp-id">{id}</div><div className="wp-t">{p.spec.title}</div>
      <div className="wp-meta">{p.spec.scope.writable.map(g => <span key={g} className="mono">{g}</span>)}</div>
      {p.spec.dependencies.length > 0 && <div className="dep">Starts after {p.spec.dependencies.map(d => byId[d.package]?.spec.title ?? d.package).join(", ")}</div>}
    </div>; })}
  </div>)}</div>;
}

function TrialDetails({ trial }: { trial: Trial }) {
  return <>
    <Disclosure summary="Prompt sent"><pre className="code" style={{ maxHeight: 360 }}>{trial.prompt ?? "Nothing was sent."}</pre></Disclosure>
    <Disclosure summary="Raw reply"><pre className="code" style={{ maxHeight: 360 }}>{trial.reply ?? "No reply."}</pre></Disclosure>
  </>;
}

/** The warning every trial shows before it runs. */
function CostWarning({ detail, runs }: { detail: PromptDetail; runs: number }) {
  const limit = minutes(detail.trial?.timeoutMs ?? 300_000);
  return <div className="warnbox">{runs === 1 ? "This sends the prompt to a model" : `This sends the prompt to a model ${runs} times, one after another`}. It uses model tokens and {runs === 1 ? "can take" : "each run can take"} up to {limit} minute{limit === 1 ? "" : "s"}. Nothing is planned and the task does not change.</div>;
}

export function TryIt({ detail, draft, current }: { detail: PromptDetail; draft: PromptChoice | null; current: number }) {
  const [choice, setChoice] = useState<PromptChoice>(draft ?? { kind: "revision", revision: current });
  const [task, setTask] = useState(""), [agent, setAgent] = useState("");
  const [trial, setTrial] = useState<Trial | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const draftKey = draft?.kind === "draft" ? draft.body + JSON.stringify(draft.params) : "";
  // typing in the editor makes the unsaved wording the one to try; undoing it falls back to the revision being edited
  useEffect(() => { setChoice(c => draft ?? (c.kind === "draft" ? { kind: "revision", revision: current } : c)); }, [draftKey]);
  const go = async () => {
    setRunning(true); setError(null); setTrial(null);
    try { setTrial(await runTrial(choice, task, agent)); } catch (e: any) { setError(e.message); } finally { setRunning(false); }
  };
  return <div className="stack" style={{ gap: 12 }}>
    <p className="muted" style={{ margin: 0 }}>Run the planner on a task with this wording and see the steps it would propose, without making a plan.</p>
    <ChoiceSelect label="Wording to try" detail={detail} draft={draft} value={choice} onChange={setChoice} />
    <TaskAndAgent task={task} setTask={setTask} agent={agent} setAgent={setAgent} />
    <CostWarning detail={detail} runs={1} />
    <div><Btn kind="primary" disabled={!task} busy={running} onClick={go}>{running ? "Planning…" : "Try it"}</Btn></div>
    {error && <div className="errbox">{error}</div>}
    {trial && <><TrialVerdict trial={trial} /><TrialLayers trial={trial} /><TrialDetails trial={trial} /></>}
  </div>;
}

/** Share of writable paths two plans have in common, as a whole percentage. */
const overlap = (a: Trial, b: Trial) => {
  const x = new Set(a.packages.flatMap(p => p.spec.scope.writable)), y = new Set(b.packages.flatMap(p => p.spec.scope.writable));
  const union = new Set([...x, ...y]);
  return union.size ? Math.round(100 * [...x].filter(g => y.has(g)).length / union.size) : 100;
};

export function CompareOnTask({ detail, draft, initial }: { detail: PromptDetail; draft: PromptChoice | null; initial: { a: PromptChoice; b: PromptChoice } | null }) {
  const [a, setA] = useState<PromptChoice>(initial?.a ?? { kind: "revision", revision: detail.active });
  const [b, setB] = useState<PromptChoice>(initial?.b ?? draft ?? { kind: "revision", revision: 0 });
  const [task, setTask] = useState(""), [agent, setAgent] = useState("");
  const [repeats, setRepeats] = useState(2);
  const [runs, setRuns] = useState<{ a: (Trial | string)[]; b: (Trial | string)[] } | null>(null);
  const [running, setRunning] = useState(false);
  useEffect(() => { if (initial) { setA(initial.a); setB(initial.b); } }, [initial]);
  const go = async () => {
    setRunning(true);
    const out = { a: [] as (Trial | string)[], b: [] as (Trial | string)[] };
    setRuns({ ...out });
    for (let i = 0; i < repeats; i++) for (const side of ["a", "b"] as const) {
      const result = await runTrial(side === "a" ? a : b, task, agent).catch((e: Error) => e.message);
      out[side] = [...out[side], result];
      setRuns({ ...out });
    }
    setRunning(false);
  };
  const trials = (list: (Trial | string)[]) => list.filter((t): t is Trial => typeof t !== "string");
  const firstOk = (list: (Trial | string)[]) => trials(list).find(t => t.ok);
  const summary = (list: (Trial | string)[]) => {
    const done = trials(list), ok = done.filter(t => t.ok);
    if (!list.length) return "Not run yet.";
    return `${ok.length} of ${list.length} accepted${ok.length ? ` · steps ${ok.map(t => t.packages.length).join(", ")} · layers ${ok.map(t => t.layers.length).join(", ")}` : ""}`;
  };
  const sameShape = (list: (Trial | string)[]) => { const ok = trials(list).filter(t => t.ok); return ok.length > 1 && new Set(ok.map(t => t.packages.length)).size === 1; };
  const firstA = runs && firstOk(runs.a), firstB = runs && firstOk(runs.b);
  return <div className="stack" style={{ gap: 12 }}>
    <p className="muted" style={{ margin: 0 }}>Plan the same task with two versions of the wording and see the results side by side. One run says little, because a model answers differently each time; run each side a few times to see how steady it is.</p>
    <div className="grid g2">
      <ChoiceSelect label="First (A)" detail={detail} draft={draft} value={a} onChange={setA} />
      <ChoiceSelect label="Second (B)" detail={detail} draft={draft} value={b} onChange={setB} />
    </div>
    <TaskAndAgent task={task} setTask={setTask} agent={agent} setAgent={setAgent} />
    <Field label="Runs of each" hint="From 1 to 5."><input aria-label="Runs of each" type="number" min={1} max={5} value={repeats} onChange={e => setRepeats(Math.max(1, Math.min(5, Number(e.target.value) || 1)))} style={{ maxWidth: 120 }} /></Field>
    <CostWarning detail={detail} runs={repeats * 2} />
    <div><Btn kind="primary" disabled={!task || running} busy={running} onClick={go}>{running ? `Running ${(runs?.a.length ?? 0) + (runs?.b.length ?? 0) + 1} of ${repeats * 2}…` : "Compare"}</Btn></div>
    {runs && <>
      {firstA && firstB && <Verdict tone="neutral">The first accepted plans share {overlap(firstA, firstB)}% of the paths they may change. A: {firstA.packages.length} steps, B: {firstB.packages.length} steps.</Verdict>}
      <div className="grid g2 compare-cols">{(["a", "b"] as const).map(side => <section key={side} className="stack" style={{ gap: 10 }} aria-label={`Results for ${side.toUpperCase()}`}>
        <h4 style={{ margin: 0 }}>{side.toUpperCase()} · {choiceLabel(side === "a" ? a : b)}</h4>
        <div className="muted">{summary(runs[side])}{sameShape(runs[side]) ? " · the same number of steps each time" : ""}</div>
        {runs[side].length === 0 && <Empty>Waiting…</Empty>}
        {runs[side].map((t, i) => typeof t === "string" ? <div key={i} className="errbox">Run {i + 1}: {t}</div> : <div key={i} className="card-lite">
          <div className="row between"><b>Run {i + 1}</b><span className="dim">{Math.round(t.durationMs / 1000)} s{t.via ? ` · ${t.via}` : ""}</span></div>
          {t.ok ? <ol className="plain-list" style={{ margin: "6px 0 0" }}>{t.packages.map(p => <li key={p.metadata.id}>{p.spec.title} <span className="dim mono">{p.spec.scope.writable.join(", ")}</span></li>)}</ol>
            : <p className="dim" style={{ margin: "6px 0 0" }}>{t.failure === "rejected" ? "Rejected" : "No plan"}: {t.reason}</p>}
          <TrialDetails trial={t} />
        </div>)}
      </section>)}</div>
    </>}
  </div>;
}
