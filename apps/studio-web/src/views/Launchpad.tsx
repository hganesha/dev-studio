import React, { useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { ago, Badge, Btn, Card, Empty, Field, Page, Stat, Table } from "../ui";
import type { RepositoryKnowledge, RkpModelOptions, RkpOptions, TaskSource } from "../../../../packages/contracts/index.ts";
import { LocalFolderPicker, SourceSelection, TargetBranch, type AttachedRepository } from "./TaskAttachments";

export function Launchpad({ go }: { go: (to: string) => void }) {
  const [ov, , reloadOv] = useApi<any>("/overview", { poll: 6000 });
  const [repos, , reloadRepos] = useApi<AttachedRepository[]>("/repositories");
  const [attached, setAttached] = useState<AttachedRepository[]>([]);
  const [inits, , reloadInits] = useApi<any[]>("/initiatives", { poll: 6000 });
  const { busy, run } = useAction();
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [workflow, setWorkflow] = useState("");
  const [verificationInputs, setVerificationInputs] = useState("");
  const [test, setTest] = useState("");
  const [previewPath, setPreviewPath] = useState("");
  const [previewBuild, setPreviewBuild] = useState("");
  const [probe, setProbe] = useState("");
  const [expectedFailure, setExpectedFailure] = useState("");
  const [sel, setSel] = useState<string[]>([]);
  const [sources, setSources] = useState<Record<string, TaskSource>>({});
  const [folderPicker, setFolderPicker] = useState<"source" | "target">();
  const [targetId, setTargetId] = useState("");
  const [targetBranch, setTargetBranch] = useState("");
  const [enableRkp, setEnableRkp] = useState(false);
  const [decisionModel, setDecisionModel] = useState<RkpOptions["decisionModel"]>();
  const [llm, setLlm] = useState<RkpOptions["llm"]>();

  const bootstrap = () => run("Register conformance fixtures", () => api("/demo/bootstrap", {}), () => { reloadRepos(); reloadOv(); });
  const previewFixture = () => run("Run UI preview fixture", () => api<{ executionId: string }>("/demo/preview", {}),
    execution => go(`cockpit?ex=${execution.executionId}`));
  const advanced = ["modernization", "performance", "migration", "conversion", "audit"].includes(workflow);
  const canPreview = !["review", "audit", "demo"].includes(workflow);
  const brownfield = !["bootstrap", "demo"].includes(workflow);
  const targeting = !["review", "audit", "demo"].includes(workflow);
  const analyze = brownfield && enableRkp;
  const [models, modelError] = useApi<RkpModelOptions & { canUseModels: boolean }>(analyze ? "/rkp/models" : null);
  const available = [...new Map([...(repos ?? []), ...attached].map(repo => [repo.id, repo])).values()];
  const picked = available.filter(repo => sel.includes(repo.id));
  const destination = available.find(repo => repo.id === targetId);
  const canBranch = destination ? destination.kind === "git" : !!picked.length && picked.every(repo => repo.kind === "git");
  const restricted = picked.some(repo => repo.restricted);
  const attach = (repo: AttachedRepository) => {
    setAttached(current => [...current.filter(item => item.id !== repo.id), repo]);
    if (folderPicker === "target") { setTargetId(repo.id); setTargetBranch(""); }
    else setSel(current => current.includes(repo.id) ? current : [...current, repo.id]);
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
  }, report => { if (report) go(`repositories?id=${report.repositoryId}&rkp=${report.id}`); });
  const create = () => run("Create initiative & plan", async () => {
    const checks = advanced ? JSON.parse(verificationInputs) : { test: test || undefined, ...(workflow === "fix" ? { probe, expectedFailure } : {}) };
    const ini = await api("/initiatives", {
      title, objective: objective || title, repositoryIds: sel, workflow: workflow || undefined,
      checks: canPreview && previewPath.trim() ? { ...checks, preview: { path: previewPath.trim(), build: previewBuild.trim() || undefined } } : checks,
      rkp,
      sources: workflow === "demo" ? undefined : Object.fromEntries(sel.flatMap(id => sources[id]
        ? [[id, { branch: sources[id].branch, folder: sources[id].folder?.trim() || undefined }]] : [])),
      target: targeting ? { repositoryId: targetId || undefined, branch: canBranch ? targetBranch.trim() || undefined : undefined } : undefined,
    });
    const plan = await api(`/initiatives/${ini.id}/plan`, {});
    return plan;
  }, (plan: any) => go(`planning?plan=${plan.id}`));

  const harnesses = ov ? Object.values(ov.harnesses) as any[] : [];
  return (
    <Page title="Launchpad" subtitle="Plan and run work against your registered repositories."
      actions={<><Btn onClick={bootstrap} busy={busy === "Register conformance fixtures"}>Load conformance fixtures</Btn>
        <Btn onClick={previewFixture} busy={busy === "Run UI preview fixture"}>Run UI preview fixture</Btn>
        <Btn kind="primary" onClick={() => go("environments")}>Open Environment Center</Btn></>}>
      <div className="grid g4" style={{ marginBottom: 14 }}>
        <Stat label="Repositories" value={ov?.counts.repositories ?? "—"} hint="registered & analysed" />
        <Stat label="Executions" value={ov?.counts.executions ?? "—"} hint={`${ov?.counts.activeExecutions ?? 0} active now`} />
        <Stat label="Environments" value={ov?.counts.environments ?? "—"} hint={`${ov?.counts.components ?? 0} registry components`} />
        <Stat label="Evidence events" value={ov?.counts.events ?? "—"} hint="append-only ledger" />
      </div>
      {ov?.reconciled?.length > 0 && <div className="warnbox" style={{ marginBottom: 14 }}><b>Restart recovery:</b> {ov.reconciled.join(" · ")}</div>}
      <div className="grid g-side">
        <div className="stack">
          <Card title="Start a task">
            <div className="grid g2">
              <div>
                <Field label="Title"><input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Greeting helpers" /></Field>
                <Field label="Objective"><textarea value={objective} onChange={(e) => setObjective(e.target.value)} placeholder="What should change, and why?" /></Field>
                <Field label="Task type"><select value={workflow} onChange={e => setWorkflow(e.target.value)}>
                  <option value="">Infer from objective</option><option value="feature">Brownfield feature</option><option value="bootstrap">Greenfield project</option>
                  <option value="fix">Bug fix</option><option value="review">Read-only review</option>
                  <option value="modernization">Modernization</option><option value="performance">Performance</option>
                  <option value="migration">Migration</option><option value="conversion">Conversion</option><option value="audit">Read-only audit</option>
                  <option value="demo">Conformance demo</option>
                </select></Field>
                {workflow === "fix" ? <>
                  <Field label="Regression command"><input value={probe} onChange={e => setProbe(e.target.value)} /></Field>
                  <Field label="Expected baseline failure"><input value={expectedFailure} onChange={e => setExpectedFailure(e.target.value)} /></Field>
                </> : null}
                {advanced ? <Field label="Verification inputs (JSON)">
                  <textarea value={verificationInputs} onChange={e => setVerificationInputs(e.target.value)} spellCheck={false} />
                </Field> : null}
                {!advanced && workflow !== "review" && workflow !== "demo" ? <Field label="Acceptance command" hint="Uses the repository test command when one can be inferred.">
                  <input value={test} onChange={e => setTest(e.target.value)} />
                </Field> : null}
                {canPreview && <Field label="Static HTML preview" hint="Optional. Enter a repository-relative HTML path."><input placeholder="dist/index.html" value={previewPath} onChange={e => setPreviewPath(e.target.value)} /></Field>}
                {canPreview && previewPath.trim() && <Field label="Preview build command" hint="Optional if the HTML is already tracked."><input value={previewBuild} onChange={e => setPreviewBuild(e.target.value)} /></Field>}
              </div>
              <div className="stack">
              <Field label="Source repositories" hint="Select a registered repository or attach a local folder.">
                <div style={{ maxHeight: 170, overflowY: "auto", border: "1px solid var(--line2)", borderRadius: 8, padding: "6px 10px" }}>
                  {!available.length && <span className="dim">No repositories attached.</span>}
                  {available.map((r) => (
                    <label key={r.id} className="chk"><input type="checkbox" checked={sel.includes(r.id)} onChange={(e) => setSel(e.target.checked ? [...sel, r.id] : sel.filter((x) => x !== r.id))} />
                      <span><b>{r.name}</b> <span className="dim">{r.profile?.summary}</span></span></label>
                  ))}
                </div>
              </Field>
              <div><Btn small onClick={() => setFolderPicker(folderPicker === "source" ? undefined : "source")}>Attach source folder</Btn></div>
              {folderPicker === "source" && <LocalFolderPicker purpose="source" attach={attach} close={() => setFolderPicker(undefined)} />}
              {workflow !== "demo" && picked.map(repo => <SourceSelection key={repo.id} repository={repo} selection={sources[repo.id] ?? {}}
                change={value => setSources(current => ({ ...current, [repo.id]: value }))} />)}
              {targeting && <>
                <Field label="Target repository or folder">
                  <select value={targetId} onChange={event => { setTargetId(event.target.value); setTargetBranch(""); }}>
                    <option value="">Same as source</option>
                    {available.filter(repo => !repo.readOnly).map(repo => <option key={repo.id} value={repo.id}>{repo.name} · {repo.kind === "git" ? "Git repository" : "Local folder"}</option>)}
                  </select>
                </Field>
                <div><Btn small onClick={() => setFolderPicker(folderPicker === "target" ? undefined : "target")}>Attach target folder</Btn></div>
                {folderPicker === "target" && <LocalFolderPicker purpose="target" attach={attach} close={() => setFolderPicker(undefined)} />}
                {canBranch && <TargetBranch repository={destination ?? (picked.length === 1 ? picked[0] : undefined)} branch={targetBranch} change={setTargetBranch} />}
                {destination?.kind === "directory" && <span className="dim">Studio delivers a verified patch to this folder.</span>}
              </>}
              </div>
            </div>
            {brownfield && <div className="stack" style={{ marginBlock: 14 }}>
              <label className="chk"><input type="checkbox" checked={enableRkp} onChange={event => setEnableRkp(event.target.checked)} />
                <span>Brownfield repository knowledge (RKP)</span>
              </label>
              {analyze && <>
                <p className="dim" style={{ margin: 0 }}>Scan the pinned source, classify components, and store the evidence in Studio.</p>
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
                {(rkp?.decisionModel || rkp?.llm) && <p className="dim" style={{ margin: 0 }}>This run sends bounded repository evidence to the selected provider.</p>}
                <div><Btn disabled={!sel.length || !models?.available || !!busy} busy={busy === "Analyze repositories"} onClick={runAnalysis}>Analyze selected repositories</Btn></div>
              </>}
            </div>}
            <div className="row gap between">

              <Btn kind="primary" disabled={!title.trim() || !sel.length || !!busy || analyze && !models?.available || workflow === "fix" && (!probe.trim() || !expectedFailure.trim()) || advanced && !verificationInputs.trim()} busy={busy === "Create initiative & plan"} onClick={create}>Analyse & plan</Btn>
            </div>
          </Card>
          <Card title="Initiatives" pad={false}>
            <Table rows={inits ?? []} empty="No initiatives yet." onRow={(r) => r.planId && go(`planning?plan=${r.planId}`)}
              cols={[{ k: "title", h: "Initiative", r: (r) => <><b>{r.title}</b><div className="dim">{r.objective}</div></> },
                { k: "status", h: "Status", r: (r) => <Badge tone={r.status === "approved" ? "ok" : "info"}>{r.status}</Badge> },
                { k: "repos", h: "Repos", r: (r) => r.repositoryIds.map((id: string) => (repos ?? []).find((x) => x.id === id)?.name ?? id).join(", ") },
                { k: "createdAt", h: "Created", r: (r) => ago(r.createdAt) }]} />
          </Card>
        </div>
        <div className="stack">
          <Card title="Coding harnesses" extra={<a href="#/governance">details</a>}>
            {harnesses.length === 0 ? <Empty>…</Empty> : harnesses.map((h) => (
              <div key={h.harness} className="row between" style={{ padding: "6px 0", borderBottom: "1px solid var(--line)" }}>
                <div><b style={{ textTransform: "capitalize" }}>{h.harness}</b><div className="dim" style={{ fontSize: 11.5 }}>{h.integration?.preferred}</div></div>
                {h.available ? <Badge tone="ok">available</Badge> : <Badge tone="muted" >not installed</Badge>}
              </div>
            ))}
            <p className="dim" style={{ marginTop: 10, fontSize: 12 }}>The conformance demo uses the fixture harness. Other workflows require an authenticated coding harness.</p>
          </Card>
          <Card title="Local runner">
            {ov ? <>
              <div className="row gap wrap" style={{ marginBottom: 8 }}><Badge>{ov.localRunner.status}</Badge><span className="chip">{ov.localRunner.platform.os}-{ov.localRunner.platform.architecture}</span><span className="chip">{ov.localRunner.capacity.cpu} vCPU · {ov.localRunner.capacity.memoryGB} GB</span>{ov.localRunner.runtimes.map((r: string) => <span key={r} className="chip">{r}</span>)}</div>
              <div className="row gap wrap">{ov.localRunner.installedComponents.map((c: any) => <span key={c.componentId} className="chip mono">{c.componentId}@{c.version}</span>)}</div>
              {!ov.docker?.available && <p className="dim" style={{ marginTop: 10, fontSize: 12 }}>Docker not detected — container runtimes are compiled as artifacts and bound to declared pools.</p>}
            </> : <Empty>…</Empty>}
          </Card>
        </div>
      </div>
    </Page>
  );
}
