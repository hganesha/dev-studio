import React, { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { Badge, Btn, Card, Disclosure, Empty, Field, Page, Popover, plural, StageBadge } from "../ui";
import { PromptVariantSelect } from "./PromptVariants";
import type { RepositoryKnowledge, RkpModelOptions, RkpOptions, TaskSource } from "../../../../packages/contracts/index.ts";
import type { AttentionItem, InitiativeSummary } from "../../../../packages/workflow-runtime/summary.ts";
import { LocalFolderPicker, SourceSelection, TargetBranch, type AttachedRepository } from "./TaskAttachments";
import { GitHubImportPicker, useGitHubConnected } from "./Connections";
import { PlannerRouteNotice } from "./PlannerRoute"; // wave3-B3
import type { EffectiveSetting, ScopedSettingKey } from "../../../../packages/contracts/index.ts";

/** The project last chosen in Work, kept in this browser (a display preference, never sent anywhere else). */
const PROJECT_KEY = "ds-project";
const storedProject = () => { try { return localStorage.getItem(PROJECT_KEY) ?? ""; } catch { return ""; } };
const SOURCE_WORDS: Record<string, string> = { repository: "a repository", project: "the project", workspace: "the workspace", installation: "this installation" };

/**
 * The defaults a new task would inherit, in a few words with where each comes from. Only what differs from Studio's own
 * default is listed, so most tasks show nothing.
 */
function InheritedSummary({ settings }: { settings?: Record<ScopedSettingKey, EffectiveSetting<any>> }) {
  if (!settings) return null;
  const words: Record<string, (value: any) => string> = {
    decompose: v => v ? "break into steps" : "plan as one step", planningVariant: v => `planning prompt “${v}”`, briefVariant: v => `brief wording “${v}”`,
    rkp: v => v ? "study the existing code first" : "do not study the code", modelTiers: () => "its own model tiers",
    skillProfile: v => `skills ${v.map((e: { skill: string }) => e.skill).join(" → ")}`, // wave2-B4
  };
  const items = (Object.keys(words) as ScopedSettingKey[]).filter(key => settings[key] && settings[key].source !== "seed" && settings[key].value !== null)
    .map(key => `${words[key](settings[key].value)} (${settings[key].lock ? "policy locked by " : "from "}${SOURCE_WORDS[settings[key].lock?.scope ?? settings[key].source] ?? settings[key].source})`);
  return items.length ? <span className="dim">Inherited defaults: {items.join(" · ")}</span> : null;
}

/** A short title for the task list, taken from the first sentence of what the person typed. */
export const deriveTitle = (text: string) => {
  const first = text.trim().split(/\n/)[0].split(/(?<=[.!?])\s/)[0].trim();
  return first.length > 72 ? first.slice(0, 71).trimEnd() + "…" : first;
};

function ReadyLine({ ov }: { ov: any }) {
  if (!ov) return <span className="dim">Checking what is available…</span>;
  if (ov.edition === "hosted") {
    return <a href="#/runners">{ov.readyWorkers ? plural(ov.readyWorkers, "remote worker") + " ready" : "Waiting for a remote worker"}</a>;
  }
  const harnesses = (Object.values(ov.harnesses) as any[]).filter(h => h.harness !== "fixture");
  const usable = harnesses.filter(h => h.available);
  const runnerOk = ov.localRunner?.status === "ready";
  const ready = usable.length > 0 && runnerOk;
  return (
    <Popover kind="ghost" align="left" label={<><span className={`dot ${ready ? "ok" : ""}`} />{ready ? "Ready to run" : "Not ready to run"}</>}>
      <div className="stack">
        <div>
          <h4 style={{ marginTop: 0 }}>Coding agents</h4>
          {harnesses.map(h => <div key={h.harness} className="row between" style={{ padding: "3px 0" }}>
            <span style={{ textTransform: "capitalize" }}>{h.harness}</span>
            {h.available ? <Badge tone="done">Available</Badge> : <span className="dim">Not installed</span>}
          </div>)}
          <a href="#/settings/credentials">Manage agent credentials</a>
          {!usable.length && <p className="dim" style={{ marginTop: 6 }}>Install and sign in to a coding agent to run real tasks. The conformance demo works without one.</p>}
        </div>
        <div>
          <h4 style={{ marginTop: 0 }}>This machine</h4>
          <p>{runnerOk ? "Ready" : "Not ready"} · {ov.localRunner.capacity.cpu} CPUs · {ov.localRunner.capacity.memoryGB} GB memory</p>
          {!ov.docker?.available && <p className="dim">Docker was not found, so agents run directly on this machine.</p>}
        </div>
        <p style={{ paddingBottom: 12 }}><a href="#/runners">Runner details</a></p>
      </div>
    </Popover>
  );
}

export function Launchpad({ go }: { go: (to: string) => void }) {
  const [ov, , reloadOv] = useApi<any>("/overview", { poll: 6000 });
  // projects: a selector appears only when there is more than one; "All projects" lists every task and inbox item
  const [projects] = useApi<{ id: string; name: string }[]>("/projects");
  const [chosenProject, setChosenProject] = useState(storedProject);
  const multiProject = (projects?.length ?? 0) > 1;
  const projectId = multiProject && projects!.some(p => p.id === chosenProject) ? chosenProject : "";
  const inProject = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  const settingsProject = projectId || (projects?.length === 1 ? projects[0].id : "");
  const [inherited] = useApi<{ settings: Record<ScopedSettingKey, EffectiveSetting<any>> }>(settingsProject ? `/effective-settings?projectId=${encodeURIComponent(settingsProject)}` : null);
  const [repos, , reloadRepos] = useApi<AttachedRepository[]>(`/repositories${inProject}`);
  const [attention] = useApi<AttentionItem[]>(`/attention${inProject}`, { poll: 4000 });
  const [summaries] = useApi<InitiativeSummary[]>(`/summaries${inProject}`, { poll: 4000 });
  const [attached, setAttached] = useState<AttachedRepository[]>([]);
  const { busy, run } = useAction();
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const [objective, setObjective] = useState("");
  const [workflow, setWorkflow] = useState("");
  const [verificationInputs, setVerificationInputs] = useState("");
  const [test, setTest] = useState("");
  const [previewPath, setPreviewPath] = useState("");
  const [previewBuild, setPreviewBuild] = useState("");
  const [probe, setProbe] = useState("");
  const [expectedFailure, setExpectedFailure] = useState("");
  const [sel, setSel] = useState<string[]>([]);
  const [touched, setTouched] = useState(false);
  const [filter, setFilter] = useState("");
  const [sources, setSources] = useState<Record<string, TaskSource>>({});
  const [folderPicker, setFolderPicker] = useState<"source" | "target">();
  const [githubPicker, setGithubPicker] = useState(false); // wave1-B5: "Import from GitHub" once an App is connected
  const githubConnected = useGitHubConnected();
  const [targetId, setTargetId] = useState("");
  const [targetBranch, setTargetBranch] = useState("");
  const [enableRkp, setEnableRkp] = useState(false);
  const [decompose, setDecompose] = useState(false);
  // an untouched choice is left to the project's default (the server resolves it); a touched one is sent explicitly
  const [rkpTouched, setRkpTouched] = useState(false);
  const [decomposeTouched, setDecomposeTouched] = useState(false);
  const [planningVariant, setPlanningVariant] = useState<string>();
  const [decisionModel, setDecisionModel] = useState<RkpOptions["decisionModel"]>();
  const [llm, setLlm] = useState<RkpOptions["llm"]>();
  const [showAll, setShowAll] = useState(false);
  const decomposeLock = inherited?.settings.decompose.lock, rkpLock = inherited?.settings.rkp.lock;
  useEffect(() => { if (inherited && !decomposeTouched) setDecompose(inherited.settings.decompose.value === true); }, [inherited, decomposeTouched]);
  useEffect(() => { if (inherited && !rkpTouched) setEnableRkp(!!inherited.settings.rkp.value); }, [inherited, rkpTouched]);
  const chooseProject = (id: string) => {
    setChosenProject(id); setSel([]); setTouched(false); setAttached([]);
    try { localStorage.setItem(PROJECT_KEY, id); } catch { /* private mode */ }
  };

  const bootstrap = () => run("Load conformance fixtures", () => api("/demo/bootstrap", {}), () => { reloadRepos(); reloadOv(); });
  const previewFixture = () => run("Run UI preview fixture", () => api<{ executionId: string }>("/demo/preview", {}), () => go("work"));
  const advanced = ["modernization", "performance", "migration", "conversion", "audit"].includes(workflow);
  const canPreview = !["review", "audit", "demo"].includes(workflow);
  const hosted = ov?.edition === "hosted";
  const brownfield = !hosted && !["bootstrap", "demo"].includes(workflow);
  const targeting = !hosted && !["review", "audit", "demo"].includes(workflow);
  const analyze = brownfield && enableRkp;
  const [models, modelError] = useApi<RkpModelOptions & { canUseModels: boolean }>(analyze ? "/rkp/models" : null);
  const available = [...new Map([...(repos ?? []), ...attached].map(repo => [repo.id, repo])).values()];
  // with a single repository there is nothing to choose
  useEffect(() => { if (!touched && available.length === 1 && !sel.length) setSel([available[0].id]); }, [available.length, touched, sel.length]);
  const picked = available.filter(repo => sel.includes(repo.id));
  const shown = available.filter(repo => !filter.trim() || repo.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const destination = available.find(repo => repo.id === targetId);
  const canBranch = destination ? destination.kind === "git" : !!picked.length && picked.every(repo => repo.kind === "git");
  const restricted = picked.some(repo => repo.restricted);
  const attach = (repo: AttachedRepository) => {
    setAttached(current => [...current.filter(item => item.id !== repo.id), repo]);
    if (folderPicker === "target") { setTargetId(repo.id); setTargetBranch(""); }
    else { setTouched(true); setSel(current => current.includes(repo.id) ? current : [...current, repo.id]); }
    setFolderPicker(undefined);
    void reloadRepos();
  };
  const allowModels = !!models?.canUseModels && !restricted;
  const rkp: RkpOptions | undefined = analyze ? {
    decisionModel: allowModels ? decisionModel : undefined,
    llm: allowModels ? llm : undefined,
  } : undefined;
  const runAnalysis = () => run("Analyze repositories", async () => {
    const reports: RepositoryKnowledge[] = [];
    for (const id of sel) reports.push(await api<RepositoryKnowledge>(`/repositories/${id}/rkp`, { ...rkp, branch: sources[id]?.branch }));
    return reports[0];
  }, report => { if (report) go(`settings/projects?id=${report.repositoryId}&rkp=${report.id}`); });
  const create = () => run("Make a plan", async () => {
    const checks = advanced ? JSON.parse(verificationInputs) : { test: test || undefined, ...(workflow === "fix" ? { probe, expectedFailure } : {}) };
    const ini = await api("/initiatives", {
      title: deriveTitle(objective), objective: objective.trim(), repositoryIds: sel, workflow: workflow || undefined,
      checks: canPreview && previewPath.trim() ? { ...checks, preview: { path: previewPath.trim(), build: previewBuild.trim() || undefined } } : checks,
      rkp: analyze ? (rkpTouched || rkp?.decisionModel || rkp?.llm ? rkp : undefined) : rkpTouched && brownfield ? null : undefined,
      decompose: workflow === "demo" ? undefined : decomposeTouched ? decompose : undefined,
      projectId: projectId || undefined,
      sources: workflow === "demo" ? undefined : Object.fromEntries(sel.flatMap(id => sources[id]
        ? [[id, { branch: sources[id].branch, folder: sources[id].folder?.trim() || undefined }]] : [])),
      target: targeting ? { repositoryId: targetId || undefined, branch: canBranch ? targetBranch.trim() || undefined : undefined } : undefined,
    });
    await api(`/initiatives/${ini.id}/plan`, { planningVariant: decompose && workflow !== "demo" ? planningVariant : undefined });
    return ini;
  }, (ini: any) => go(`work/${ini.id}`));

  const canCreate = !!objective.trim() && !!sel.length && !busy && !(analyze && !models?.available)
    && !(workflow === "fix" && (!probe.trim() || !expectedFailure.trim())) && !(advanced && !verificationInputs.trim());
  const newTask = () => { window.scrollTo({ top: 0 }); document.querySelector(".main")?.scrollTo({ top: 0, behavior: "smooth" }); promptRef.current?.focus(); };
  const tasks = summaries ?? [];
  const listed = showAll ? tasks : tasks.slice(0, 6);

  return (
    <Page title="Work" subtitle="Say what should change. Studio plans it, does the work, and brings it back for your review."
      actions={<>
        {ov && !hosted && <Popover kind="ghost" label="Developer">
          <div className="stack" style={{ paddingBottom: 12 }}>
            <p className="dim">Sample data and fixtures for trying Studio without a real project.</p>
            <div><Btn small onClick={bootstrap} busy={busy === "Load conformance fixtures"}>Load conformance fixtures</Btn></div>
            <div><Btn small onClick={previewFixture} busy={busy === "Run UI preview fixture"}>Run UI preview fixture</Btn></div>
          </div>
        </Popover>}
        {ov?.browserSession && <Btn kind="ghost" onClick={async () => {
          const result = await fetch("/auth/logout", { method: "POST" });
          if (result.ok) window.location.replace("/auth/signed-out");
        }}>Sign out</Btn>}
        <Btn kind="primary" onClick={newTask}>New task</Btn>
      </>}>
      {ov?.reconciled?.length > 0 && <div className="warnbox" style={{ marginBottom: 20 }}><b>Restart recovery:</b> {ov.reconciled.join(" · ")}</div>}

      <section className="stack" aria-label="Needs your attention" style={{ marginBottom: 28 }}>
        <h2 className="section-h">Needs your attention</h2>
        {!attention ? <div className="dim">Checking…</div> : attention.length === 0
          ? <div className="calm-row"><span className="dot ok" />Nothing needs you.</div>
          : <div className="list-rows">{attention.slice(0, 6).map((a, i) => (
            <a key={i} href={a.link} className="list-row">
              <span className="dot warn" />
              <span className="grow"><span>{a.text}</span><span className="dim"> · {a.initiativeTitle}</span></span>
              <span className="row-go">Open</span>
            </a>))}
          </div>}
      </section>

      <Card title="What should change?">
        <div className="field">
          <textarea ref={promptRef} aria-label="What should change?" value={objective} onChange={e => setObjective(e.target.value)} className="prompt"
            placeholder="For example: add a farewell helper next to the greeting helper, with tests." />
        </div>
        {multiProject && <div className="row gap project-select" style={{ marginBottom: 10 }}>
          <span className="dim" id="project-select-label">Project</span>
          <select aria-label="Project" value={projectId} onChange={e => chooseProject(e.target.value)} style={{ width: "auto", minWidth: 180 }}>
            <option value="">All projects</option>
            {projects!.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <span className="dim">{projectId ? "Tasks, inbox and repositories of this project" : "Every project's tasks and inbox"}</span>
        </div>}
        <Field label="Repository" hint={available.length ? undefined : hosted ? "Import a repository from an installed GitHub App." : "Choose a project folder for Studio to work in."}>
          <div className="stack" style={{ gap: 10 }}>
            {available.length > 5 && <input aria-label="Filter repositories" placeholder="Filter repositories" value={filter} onChange={e => setFilter(e.target.value)} />}
            <div className="list-box" role="group" aria-label="Repositories" style={{ maxHeight: 188 }}>
              {!available.length && <Empty>
                <span>No repositories yet.</span>
                {ov && !hosted && <Btn small onClick={() => setFolderPicker("source")}>Add a folder</Btn>}
                {hosted && !githubConnected && <a href="#/settings/connections">Connect GitHub</a>}
                {githubConnected && <Btn small onClick={() => setGithubPicker(true)}>Import from GitHub</Btn>}
                {ov && !hosted && <Btn small onClick={bootstrap} busy={busy === "Load conformance fixtures"}>Use sample repositories</Btn>}
              </Empty>}
              {shown.map(r => (
                <label key={r.id} className="chk"><input type="checkbox" checked={sel.includes(r.id)} onChange={e => { setTouched(true); setSel(e.target.checked ? [...sel, r.id] : sel.filter(x => x !== r.id)); }} />
                  <span><b>{r.name}</b> <span className="dim">{r.profile?.summary}</span></span></label>
              ))}
              {available.length > 0 && !shown.length && <span className="dim">No repository matches “{filter}”.</span>}
            </div>
            {available.length > 0 && <div className="row gap">{ov && !hosted && <Btn small kind="ghost" onClick={() => setFolderPicker(folderPicker === "source" ? undefined : "source")}>Add a folder…</Btn>}
              {githubConnected && <Btn small kind="ghost" onClick={() => setGithubPicker(!githubPicker)}>Import from GitHub…</Btn>}</div>}
            {!hosted && folderPicker === "source" && <LocalFolderPicker purpose="source" attach={attach} close={() => setFolderPicker(undefined)} projectId={projectId || undefined} />}
            {githubPicker && <GitHubImportPicker projectId={projectId || undefined} attach={repo => { setGithubPicker(false); attach(repo); }} close={() => setGithubPicker(false)} />}
          </div>
        </Field>

        <Disclosure summary="Advanced options">
          <div className="stack">
            <Field label="Kind of work" hint="Studio works this out from your description unless you choose.">
              <select aria-label="Kind of work" value={workflow} onChange={e => setWorkflow(e.target.value)}>
                <option value="">Work it out for me</option><option value="feature">Add a feature</option><option value="bootstrap">Start a new project</option>
                <option value="fix">Fix a bug</option><option value="review">Read-only review</option>
                <option value="modernization">Modernization</option><option value="performance">Performance</option>
                <option value="migration">Migration</option><option value="conversion">Conversion</option><option value="audit">Read-only audit</option>
                {!hosted && <option value="demo">Conformance demo</option>}
              </select>
            </Field>
            {workflow === "fix" && <div className="grid g2">
              <Field label="Regression command"><input value={probe} onChange={e => setProbe(e.target.value)} /></Field>
              <Field label="Expected failure before the fix"><input value={expectedFailure} onChange={e => setExpectedFailure(e.target.value)} /></Field>
            </div>}
            {advanced && <Field label="Verification inputs (JSON)"><textarea value={verificationInputs} onChange={e => setVerificationInputs(e.target.value)} spellCheck={false} /></Field>}
            {!advanced && workflow !== "review" && workflow !== "demo" && <Field label="Acceptance command" hint="Uses the repository test command when one can be inferred.">
              <input value={test} onChange={e => setTest(e.target.value)} />
            </Field>}
            {canPreview && <div className="grid g2">
              <Field label="Static HTML preview" hint="Optional. A repository-relative HTML path."><input placeholder="dist/index.html" value={previewPath} onChange={e => setPreviewPath(e.target.value)} /></Field>
              {previewPath.trim() && <Field label="Preview build command" hint="Optional if the HTML is already tracked."><input value={previewBuild} onChange={e => setPreviewBuild(e.target.value)} /></Field>}
            </div>}
            {workflow !== "demo" && picked.map(repo => <SourceSelection key={repo.id} repository={repo} selection={sources[repo.id] ?? {}}
              change={value => setSources(current => ({ ...current, [repo.id]: value }))} />)}
            {targeting && <div className="stack" style={{ gap: 10 }}>
              <Field label="Deliver to" hint={destination?.kind === "directory" ? "Studio delivers a verified patch to this folder." : undefined}>
                <select aria-label="Deliver to" value={targetId} onChange={event => { setTargetId(event.target.value); setTargetBranch(""); }}>
                  <option value="">Same repository as the source</option>
                  {available.filter(repo => !repo.readOnly).map(repo => <option key={repo.id} value={repo.id}>{repo.name} · {repo.kind === "git" ? "Git repository" : "Local folder"}</option>)}
                </select>
              </Field>
              <div><Btn small onClick={() => setFolderPicker(folderPicker === "target" ? undefined : "target")}>Attach target folder</Btn></div>
              {folderPicker === "target" && <LocalFolderPicker purpose="target" attach={attach} close={() => setFolderPicker(undefined)} projectId={projectId || undefined} />}
              {canBranch && <TargetBranch repository={destination ?? (picked.length === 1 ? picked[0] : undefined)} branch={targetBranch} change={setTargetBranch} />}
            </div>}
            {workflow !== "demo" && <label className="chk"><input type="checkbox" checked={decompose} disabled={!!decomposeLock} onChange={e => { setDecomposeTouched(true); setDecompose(e.target.checked); }} />
              <span>Break into steps <span className="dim">· split a large request into several smaller steps{decomposeLock ? ` · Policy locked: ${decomposeLock.reason}` : ""}</span></span></label>}
            {decompose && workflow !== "demo" && <PromptVariantSelect promptId="planning.decompose" label="Planning prompt"
              hint="A named variant from Settings → Prompts. The plan records which one it was made with." value={planningVariant} onChange={setPlanningVariant} />}
            {decompose && workflow !== "demo" && settingsProject && <PlannerRouteNotice path={`/projects/${encodeURIComponent(settingsProject)}/planner-route`} /> /* wave3-B3 */}
            {brownfield && <div className="stack" style={{ gap: 10 }}>
              <label className="chk"><input type="checkbox" checked={enableRkp} disabled={!!rkpLock} onChange={event => { setRkpTouched(true); setEnableRkp(event.target.checked); }} />
                <span>Study the existing code first <span className="dim">· repository knowledge (RKP){rkpLock ? ` · Policy locked: ${rkpLock.reason}` : ""}</span></span>
              </label>
              {analyze && <>
                <p className="dim">Scans the pinned source, classifies components, and stores the evidence in Studio.</p>
                {modelError ? <div className="errbox">{modelError}</div> : models?.available === false
                  ? <p className="dim">Configure the RKP engine on the control plane to run this analysis.</p> : null}
                <div className="grid g2">
                  <Field label="Decision model" hint={allowModels ? "Used when classification rules leave a choice." : "Model use requires an approver and an unrestricted repository."}>
                    <select value={allowModels ? decisionModel ?? "" : ""} disabled={!allowModels || !models?.decisionModels.length}
                      onChange={event => setDecisionModel(event.target.value as RkpOptions["decisionModel"] || undefined)}>
                      <option value="">Rules only</option>
                      {(models?.decisionModels ?? []).map(model => <option key={model.id} value={model.id}>{model.model}</option>)}
                    </select>
                  </Field>
                  <Field label="LLM hypotheses" hint={models?.llmModel ?? "No approved LLM configured."}>
                    <select value={allowModels ? llm ?? "" : ""} disabled={!allowModels || !models?.llmModel}
                      onChange={event => setLlm(event.target.value as RkpOptions["llm"] || undefined)}>
                      <option value="">Off</option>
                      <option value="behavior">Behavior candidates</option>
                      <option value="business-rules">Business rules and workflows</option>
                      <option value="both">Behavior and business rules</option>
                    </select>
                  </Field>
                </div>
                {(rkp?.decisionModel || rkp?.llm) && <p className="dim">This run sends bounded repository evidence to the selected provider.</p>}
                <div><Btn disabled={!sel.length || !models?.available || !!busy} busy={busy === "Analyze repositories"} onClick={runAnalysis}>Analyze selected repositories</Btn></div>
              </>}
            </div>}
          </div>
        </Disclosure>

        <InheritedSummary settings={inherited?.settings} />
        <div className="row between wrap" style={{ marginTop: 20 }}>
          {/* with no repository there is nothing to run in: the footer names that next step instead of "Ready to run" */}
          {ov && !hosted && repos && !available.length
            ? <Btn kind="ghost" onClick={() => setFolderPicker("source")}><span className="dot warn" aria-hidden /> Add a repository to run</Btn>
            : <ReadyLine ov={ov} />}
          <Btn kind="primary" disabled={!canCreate} busy={busy === "Make a plan"} onClick={create}>Make a plan</Btn>
        </div>
      </Card>

      <section className="stack" aria-label="Recent tasks" style={{ marginTop: 32 }}>
        <h2 className="section-h">Recent tasks</h2>
        {!summaries ? <div className="dim">Loading…</div> : tasks.length === 0
          ? <div className="calm-row">No tasks yet. Describe a change above to get started.</div>
          : <div className="list-rows">{listed.map(s => (
            <a key={s.initiativeId} href={`#/work/${s.initiativeId}`} className="list-row">
              <span className="grow"><b>{s.title}</b><div className="muted">{s.headline}</div></span>
              <StageBadge summary={s} />
            </a>))}
          </div>}
        {tasks.length > 6 && <div><Btn small kind="ghost" onClick={() => setShowAll(!showAll)}>{showAll ? "Show fewer" : `Show all ${tasks.length} tasks`}</Btn></div>}
      </section>
    </Page>
  );
}
