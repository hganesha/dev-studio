import React, { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { Bar, Btn, cx, ErrorBox, Field, Loading, Page, Popover, STAGES } from "../ui";
import type { AttentionItem, InitiativeSummary, NextAction, Stage } from "../../../../packages/workflow-runtime/summary.ts";
import { Cockpit } from "./Cockpit";
import { Changes } from "./Changes";
import { Integration } from "./Integration";
import { PlanTab, type Overrides } from "./PlanTab";
import { PromptVariantSelect } from "./PromptVariants";

type Tab = "plan" | "run" | "review" | "deliver";
const TABS: Tab[] = ["plan", "run", "review", "deliver"];
const tabFor = (stage: Stage): Tab => (stage === "done" ? "deliver" : stage);
const HARNESSES = ["codex", "claude", "opencode", "pi", "fixture"];
/** Attention that duplicates the primary button is left out of the list. */
const DUPLICATES_PRIMARY = new Set(["start", "plan-approval", "review"]);

/** The server's remedy label names a network profile; the button only needs to say what happens. */
const buttonLabel = (a: NextAction) => a.label.replace(/^Allow \S+ access and continue$/, "Allow and continue");

interface Runner {
  runnerId: string;
  poolId: string;
  platform: { os: string; architecture: string };
  runtimes: string[];
  status: string;
  jobTransport?: string;
  declaredOnly?: boolean;
  executionUnavailable?: string;
}

function RunSettings({ stage, value, onChange, ov, pinned, runners }: { pinned?: string; stage: Stage; value: Overrides & { strategy?: string }; onChange: (v: Overrides & { strategy?: string }) => void; ov: any; runners: Runner[] }) {
  const changed = !!(value.network || value.runnerId || value.harness || value.strategy || value.briefVariant);
  const set = (patch: Partial<typeof value>) => onChange({ ...value, ...patch });
  return <Popover label={changed ? "Run settings •" : "Run settings"}>
    <p className="dim" style={{ marginBottom: 14 }}>Everything is automatic unless you change it here.</p>
    <Field label="Network access" hint="Only change this if a run is blocked or the agent needs model access.">
      <select aria-label="Execution network policy" value={value.network ?? ""} onChange={e => set({ network: e.target.value || undefined })}>
        <option value="">Default (most restricted)</option>
        <option value="approved-registry">Package registry access{ov?.network?.remedy ? " (not enforced on this machine)" : ""}</option>
        <option value="approved-model-endpoints">Isolated model endpoints</option>
      </select>
    </Field>
    <Field label="Runner">
      <select aria-label="Execution runner" disabled={!!pinned} value={pinned ?? value.runnerId ?? ""} onChange={e => set({ runnerId: e.target.value || undefined })}>
        <option value="">Automatic</option>
        {runners.map(r => <option key={r.runnerId} value={r.runnerId}>{r.runnerId} · {r.platform.os}/{r.platform.architecture} · {r.runtimes.join(", ")}</option>)}
      </select>
    </Field>
    <Field label="Coding agent">
      <select aria-label="Execution agent" value={value.harness ?? ""} onChange={e => set({ harness: e.target.value || undefined })}>
        <option value="">Automatic (as planned)</option>{HARNESSES.map(h => <option key={h}>{h}</option>)}
      </select>
    </Field>
    {(stage === "plan" || stage === "run") && <PromptVariantSelect promptId="dispatch.task-brief" label="Brief wording"
      hint="A named variant of the task brief from Settings → Prompts, for the steps started from here." value={value.briefVariant} onChange={briefVariant => set({ briefVariant })} />}
    {(stage === "review" || stage === "deliver") && <Field label="Deliver as">
      <select aria-label="Delivery method" value={value.strategy ?? ""} onChange={e => set({ strategy: e.target.value || undefined })}>
        <option value="">{ov?.edition === "hosted" ? "Patch file (default)" : "Repository default"}</option>
        {ov?.edition !== "hosted" && <option value="local-commit">Local commit</option>}<option value="patch-bundle">Patch file</option><option value="pull-request">GitHub draft pull request</option>
      </select>
    </Field>}
  </Popover>;
}

function Stepper({ summary, tab, go }: { summary: InitiativeSummary; tab: Tab; go: (t: Tab) => void }) {
  const at = summary.stage === "done" ? STAGES.length : STAGES.findIndex(s => s.id === summary.stage);
  return <nav className="stepper" aria-label="Progress">
    {STAGES.map((s, i) => {
      const state = i < at ? "past" : i === at ? "now" : "next";
      return <React.Fragment key={s.id}>
        {i > 0 && <span className={cx("step-line", i <= at && "past")} aria-hidden />}
        <button className={cx("step-i", state, tab === s.id && "sel")} aria-current={state === "now" ? "step" : undefined} onClick={() => go(s.id)}>
          <span className="step-dot">{state === "past" ? "✓" : i + 1}</span>{s.label}
        </button>
      </React.Fragment>;
    })}
  </nav>;
}

export function Initiative({ id, tab: urlTab, q, go }: { id: string; tab?: string; q: Record<string, string>; go: (to: string) => void }) {
  const [summary, err, reloadSummary] = useApi<InitiativeSummary>(`/initiatives/${id}/summary`, { poll: 2500 });
  const [plan, , reloadPlan] = useApi<any>(summary?.planId ? `/plans/${summary.planId}` : null, { poll: 3000 });
  const [ov] = useApi<any>("/overview", { poll: 8000 });
  const [inventory] = useApi<{ runners: Runner[] }>("/runners", { poll: 8000 });
  const [settings, setSettings] = useState<Overrides & { strategy?: string }>({});
  const { busy, run } = useAction();
  const chain = useRef(false);
  const prevStage = useRef<Stage | undefined>(undefined);
  const explicit = TABS.includes(urlTab as Tab) ? (urlTab as Tab) : undefined;
  const tab: Tab = explicit ?? (summary ? tabFor(summary.stage) : "plan");
  const openTab = (t: Tab, query = "") => go(`work/${id}/${t}${query}`);
  const reload = () => { void reloadSummary(); void reloadPlan(); };

  // follow the flow: when the stage moves on, a person who was looking at the old stage moves with it
  useEffect(() => {
    if (!summary) return;
    const before = prevStage.current; prevStage.current = summary.stage;
    if (before && before !== summary.stage && tab === tabFor(before)) go(`work/${id}/${tabFor(summary.stage)}`);
    if (summary.stage === "done") chain.current = false;
  }, [summary?.stage]);

  const overrides = (a: NextAction): Record<string, unknown> => {
    if (a.endpoint.endsWith("/approve")) return { executionTarget: { runnerId: settings.runnerId, harness: settings.harness, network: settings.network } };
    if (/dispatch/.test(a.endpoint)) return { network: settings.network, runnerId: settings.runnerId, harness: settings.harness, briefVariant: settings.briefVariant };
    if (a.endpoint.endsWith("/integration/enqueue")) return { strategy: settings.strategy };
    return {};
  };
  const perform = (a: NextAction) => run(buttonLabel(a), () => {
    const extra = Object.fromEntries(Object.entries(overrides(a)).filter(([k, v]) => v !== undefined && !(k in a.body)));
    return api(a.endpoint.replace(/^\/api/, ""), { ...a.body, ...extra });
  }, () => {
    // after approving or delivering, carry straight on into the next run of work
    chain.current = /\/approve$/.test(a.endpoint) || a.endpoint.endsWith("/integration/enqueue");
    reload();
  });
  const next = summary?.nextAction ?? null;
  useEffect(() => {
    if (chain.current && next && next.endpoint.endsWith("/dispatch-ready") && !busy) { chain.current = false; void perform(next); }
  }, [summary]);

  if (err && !summary) return <Page title="Task"><ErrorBox error={err} /><p><a href="#/work">Back to all tasks</a></p></Page>;
  if (!summary) return <Page title="Task"><Loading /></Page>;

  const remedy = ov?.network?.remedy;
  const showConsent = remedy && (summary.stage === "plan" || (summary.stage === "run" && !!next && /dispatch-ready/.test(next.endpoint)));
  const attention = summary.attention.filter(a => !DUPLICATES_PRIMARY.has(a.kind));
  // the item's link names the exact plan revision, step, attempt, request or delivery it is about
  const open = (a: AttentionItem) => go(a.link.replace(/^#\//, ""));
  const staleRevision = tab === "plan" && plan && q.plan && q.plan !== plan.id ? q.revision : undefined;
  const { done, total } = summary.progress;
  const selected = plan?.executionTarget?.runnerId ?? settings.runnerId;
  const runners = (inventory?.runners ?? []).filter(r => r.status === "ready" && !r.declaredOnly && !r.executionUnavailable);
  const destinations = (selected ? inventory?.runners ?? [] : runners).filter(r => r.jobTransport === "pull-v1" && (!selected || r.runnerId === selected));
  const sources = new Set<string>();
  for (const step of plan?.packages ?? []) {
    for (const repo of step.spec.repositories) sources.add(repo.id + "@" + repo.baseline.slice(0, 10));
  }

  return (
    <Page title={summary.title} subtitle={plan?.solutionDesign.summary} actions={<a href="#/work" className="btn ghost">← All tasks</a>}>
      <Stepper summary={summary} tab={tab} go={t => openTab(t)} />

      <section className="now-card" aria-label="Where things stand">
        <div className="grow">
          <p className="now-line" role="status">{summary.headline}</p>
          {plan?.executionTarget && <p>Approved target · {plan.executionTarget.runnerId} · {plan.executionTarget.runtime} · {plan.executionTarget.platform.os}/{plan.executionTarget.platform.architecture}</p>}
          {total > 0 && <div className="now-progress"><Bar value={done} max={total} tone="ok" /><span className="muted">{done} of {total} step{total === 1 ? "" : "s"} done</span></div>}
        </div>
        <div className="row gap wrap now-actions">
          {summary.stage !== "done" && <RunSettings runners={runners} pinned={plan?.executionTarget?.runnerId} stage={summary.stage} value={settings} onChange={setSettings} ov={ov} />}
          {next && <Btn kind="primary" busy={!!busy} onClick={() => perform(next)}>{buttonLabel(next)}</Btn>}
        </div>
      </section>

      {(summary.stage === "plan" || summary.stage === "run") && destinations.length > 0 && (
        <section className="note" aria-label="Remote source transfer" style={{ marginBottom: 20 }}>
          <b>{selected ? "Remote worker" : "Automatic placement may use a remote worker"}</b>
          <p>{destinations.map(r => `${r.runnerId} · ${r.poolId} · ${r.platform.os}/${r.platform.architecture} · ${r.runtimes.join(", ")}`).join(" · ")}</p>
          {sources.size > 0 && <p>Planned sources · {[...sources].join(", ")}</p>}
          <p>The worker receives the pinned source, reachable Git history, shared read-only files and any checkpoint changes.
            It returns patches and check results. Studio publishes from the controller.</p>
        </section>
      )}

      {showConsent && (settings.network === remedy.network
        ? <div className="note" style={{ marginBottom: 20 }}>This task will run with trusted local access: no network limit is enforced on this machine. <a href="#" onClick={e => { e.preventDefault(); setSettings({ ...settings, network: undefined }); }}>Undo</a></div>
        : <div className="warnbox row gap between wrap" style={{ marginBottom: 20 }}>
            <span>{remedy.plainText}</span>
            <Btn onClick={() => setSettings({ ...settings, network: remedy.network })}>Allow for this task</Btn>
          </div>)}

      {attention.length > 0 && <section className="stack" style={{ marginBottom: 24 }} aria-label="Needs your attention">
        <h2 className="section-h">Needs your attention</h2>
        <div className="list-rows">{attention.map((a, i) => <button key={i} className="list-row as-btn" onClick={() => open(a)}>
          <span className="dot warn" /><span className="grow">{a.text}</span><span className="row-go">Open</span>
        </button>)}</div>
      </section>}

      {staleRevision && <div className="note" role="status" style={{ marginBottom: 20 }}>
        The link you followed was for revision {staleRevision} of the plan. This is revision {plan.revision}, the current one.</div>}
      {tab === "plan" && <PlanTab summary={summary} plan={plan} overrides={settings} reload={reload} go={go} />}
      {tab === "run" && <Cockpit planId={summary.planId} packages={summary.packages} attention={summary.attention} q={q} go={go} onChanged={reload} />}
      {tab === "review" && <Changes planId={summary.planId} packages={summary.packages} q={q} />}
      {tab === "deliver" && <Integration summary={summary} />}
    </Page>
  );
}

