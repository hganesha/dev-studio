import React, { useState } from "react";
import { api } from "../api";
import { tierSourceWords } from "../tierWords";
import { useAction, useApi } from "../hooks";
import { Badge, Btn, Card, checkLabel, Disclosure, Drawer, Empty, Field, KV, Segmented, Table, time } from "../ui";
import type { ExecutionPlan, PromptRef, RepositoryKnowledgeRef, WorkPackage } from "../../../../packages/contracts/index.ts";
import type { InitiativeSummary, PackageSummary } from "../../../../packages/workflow-runtime/summary.ts";
import { PlanRevisions } from "./PromptVariants";
import { StepSkills } from "./StepSkills";
import { StepTools } from "./ToolEvidence"; // wave 2 merge: chunk A's tool grants
import { PlanProfile } from "./ExecutionProfiles"; // wave2-B2
import { PlanRoute } from "./PlannerRoute"; // wave3-B3

export interface Overrides { network?: string; runnerId?: string; harness?: string; briefVariant?: string }
const HARNESSES = ["codex", "claude", "opencode", "pi", "fixture"];

/** Badge tone for a package state, matching the three-tone rule. */
export const packageTone = (state: string) =>
  ["Delivered", "Integrated"].includes(state) ? "done"
  : ["Provisioning", "Running", "Verifying"].includes(state) ? "live"
  : ["Failed", "Blocked", "ApprovalRequired", "Interrupted", "RepairRequired", "IntegrationQueued"].includes(state) ? "attention" : "neutral";

const firstSentence = (s?: string) => (s ?? "").split(/(?<=[.!?])\s/)[0];

/** The planning prompt the plan was made from, the model's raw reply and the prompt revisions used. Loaded when opened. */
function PlannerPrompt({ plan }: { plan: ExecutionPlan }) {
  const [data, setData] = useState<{ prompt: string | null; reply: string | null } | null>(null);
  const [error, setError] = useState("");
  if (!plan.promptRefs?.length) return null;
  const load = (e: React.SyntheticEvent<HTMLDetailsElement>) => {
    if (e.currentTarget.open && !data) api(`/plans/${plan.id}/planner-prompt`).then(setData, (err: Error) => setError(err.message));
  };
  const revision = (ref: PromptRef) => ref.revision ? `revision ${ref.revision}` : "default";
  return <details className="disclosure" onToggle={load} style={{ marginBottom: 12 }}><summary>Planner prompt</summary>
    <div className="row gap wrap">{plan.promptRefs.map(ref => <span className="chip" key={ref.id} title={ref.digest}>{ref.id} · {revision(ref)}</span>)}
      {plan.promptVariant && <span className="chip">variant “{plan.promptVariant}”</span>}</div>
    {error && <p className="dim">{error}</p>}
    {data && <>
      <h4>Prompt sent to the planner</h4>
      <pre className="code" style={{ maxHeight: 360 }}>{data.prompt ?? "Not stored with this plan."}</pre>
      <h4>Raw reply</h4>
      <pre className="code" style={{ maxHeight: 360 }}>{data.reply ?? "No reply. The plan's decisions say why."}</pre>
    </>}
  </details>;
}

interface PublishingView {
  publish: { registry: string; tokenEnv?: string; tag?: string; repositories?: string[] } | null; eligible: boolean; editable: boolean; spans: boolean;
  repositories: { id: string; name: string; eligible: boolean; selected: boolean; package: { name: string; version?: string } | null }[];
  package: { name: string; version?: string } | null; tokenEnv: string; tokenSet: boolean; tokenSecrets?: { kind: string; id: string }[];
}

/** Choose whether this step's repository is published as a package once delivered. Only before the plan is approved. */
function PublishSection({ planId, pkgId, reload }: { planId: string; pkgId: string; reload: () => void }) {
  const [info, error, load] = useApi<PublishingView>(`/plans/${planId}/packages/${pkgId}/publishing`);
  const { busy, run } = useAction();
  const [registry, setRegistry] = useState(""), [tokenEnv, setTokenEnv] = useState(""), [tag, setTag] = useState("");
  const [edit, setEdit] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  if (error || !info) return null;
  const current = info.publish;
  if (!info.eligible && !current) return null; // no package.json with a name here, or a step across repositories: nothing to offer
  const after = () => { setEdit(false); load(); reload(); };
  const published = info.repositories.filter(r => r.selected && r.package).map(r => r.package!.name);
  const startEdit = () => { setPicked(info.spans ? info.repositories.filter(r => r.selected).map(r => r.id) : []); setEdit(true); };
  return <section><h4 style={{ marginTop: 0 }}>Publish as a package</h4>
    {current && !edit && <>
      <p style={{ marginTop: 0 }}>When this is delivered, <b>{published.join(", ") || info.package?.name}</b> {published.length > 1 ? "are" : "is"} published to <span className="mono">{current.registry}</span>{current.tag ? <> (tag <span className="mono">{current.tag}</span>)</> : null}. The step has to raise the version{!info.spans && info.package?.version ? <> (now {info.package.version})</> : null}, and it is not done until it has; the package is published after every repository in the task has been delivered, and taken down again if the delivery is undone.</p>
      {!info.tokenSet && !info.tokenSecrets?.length && <div className="warnbox">The credential variable <span className="mono">{current.tokenEnv ?? info.tokenEnv}</span> is not set on this server, so delivery will stop before anything is delivered. Set it, then deliver.</div>}
      {!info.tokenSet && !!info.tokenSecrets?.length && <div className="dim">The credential variable <span className="mono">{current.tokenEnv ?? info.tokenEnv}</span> is not set on this server. A registry token is set for {info.tokenSecrets.map(s => `${s.kind} ${s.id}`).join(", ")} (Settings → Environments); delivery uses it when the step runs there, and stops before anything is delivered otherwise.</div>}
      {info.editable && <div className="row gap"><Btn small onClick={() => { setRegistry(current.registry); setTokenEnv(current.tokenEnv ?? ""); setTag(current.tag ?? ""); startEdit(); }}>Change</Btn>
        <Btn small kind="ghost" busy={busy === "Stop publishing"} onClick={() => run("Stop publishing", () => api(`/plans/${planId}/packages/${pkgId}/publishing`, undefined, "DELETE"), after)}>Don’t publish</Btn></div>}
    </>}
    {!current && !edit && <>
      <p className="muted" style={{ marginTop: 0 }}>Off. {!info.spans && info.package?.name ? <>This repository is the package <b>{info.package.name}</b>{info.package.version ? ` (${info.package.version})` : ""}. </> : null}Publish it so steps that depend on this one can install the new version.</p>
      {info.editable ? <Btn small onClick={startEdit}>{info.spans ? "Publish a package…" : "Publish this package…"}</Btn> : <p className="dim">Publishing is chosen before the plan is approved.</p>}
    </>}
    {edit && <div className="stack">
      {info.spans && <Field label="Which repositories are packages?" hint="Only repositories with a named, public package.json can be chosen.">
        <div className="col">{info.repositories.map(r => <label key={r.id} className="row gap" style={{ opacity: r.eligible ? 1 : 0.5 }}>
          <input type="checkbox" disabled={!r.eligible} checked={picked.includes(r.id)} onChange={e => setPicked(e.target.checked ? [...picked, r.id] : picked.filter(id => id !== r.id))} aria-label={`Publish ${r.name}`} />
          {r.name}{r.package?.name ? <span className="dim"> · {r.package.name}{r.package.version ? ` ${r.package.version}` : ""}</span> : <span className="dim"> · no package</span>}</label>)}</div></Field>}
      <Field label="Registry address" hint="An npm-compatible registry you control. Nothing is published anywhere else."><input aria-label="Registry address" value={registry} onChange={e => setRegistry(e.target.value)} placeholder="https://registry.example.com/" /></Field>
      <Field label="Credential variable" hint={<>The name of the server environment variable that holds the token (the token itself is never entered here). Default <span className="mono">{info.tokenEnv}</span>.</>}><input aria-label="Credential variable" value={tokenEnv} onChange={e => setTokenEnv(e.target.value)} placeholder={info.tokenEnv} /></Field>
      <Field label="Tag (optional)" hint="Leave empty for latest."><input aria-label="Tag" value={tag} onChange={e => setTag(e.target.value)} /></Field>
      <div className="row gap"><Btn kind="primary" disabled={!registry.trim() || (info.spans && !picked.length)} busy={busy === "Save publishing"} onClick={() => run("Save publishing", () => api(`/plans/${planId}/packages/${pkgId}/publishing`, { registry: registry.trim(), tokenEnv: tokenEnv.trim() || undefined, tag: tag.trim() || undefined, ...(info.spans && { repositories: picked }) }, "PUT"), after)}>Save</Btn>
        <Btn kind="ghost" onClick={() => setEdit(false)}>Cancel</Btn></div>
    </div>}
  </section>;
}

const LEVELS = ["low", "medium", "high"] as const;
const SOURCE: Record<string, string> = { planner: "rated by the planner", default: "standard plan", person: "set by a person" };
/** What a step's tier means for its planned agent, in words: "Claude Code runs it on opus, effort high". */
const tierRuns = (t?: { harness: string; model?: string; effort?: string; ignored?: string }) => !t ? "" : t.ignored ? t.ignored
  : `${t.harness} runs it on ${t.model ?? "its default model"}${t.effort ? `, effort ${t.effort}` : ""}`;

/** The step's complexity, which is its model tier. Changeable until the plan is approved; the approved plan covers it. */
function TierSection({ wp, plan, planId, reload }: { wp: WorkPackage; plan: any; planId: string; reload: () => void }) {
  const { busy, run } = useAction();
  const complexity = wp.spec.complexity;
  const level = complexity?.level ?? "medium";
  const planned = plan?.modelTiers?.[wp.metadata.id];
  return <section><h4 style={{ marginTop: 0 }}>Model tier</h4>
    <p style={{ marginTop: 0 }}><b>{level[0].toUpperCase() + level.slice(1)}</b>{complexity ? <span className="dim"> · {SOURCE[complexity.source] ?? complexity.source}</span> : null}
      {complexity?.reason ? <> — {complexity.reason}</> : null}</p>
    {planned && <p className="muted" style={{ marginTop: 0 }}>{tierRuns(planned)}. {level === "high" ? "If its checks fail, another agent is tried." : "If its checks fail, it is retried once a tier higher before another agent is tried."}</p>}
    {plan?.approved ? <p className="dim">The tier is chosen before the plan is approved.</p>
      : <div className="row gap wrap" role="group" aria-label="Model tier for this step">
        {LEVELS.map(l => <Btn key={l} small kind={l === level ? "primary" : "default"} disabled={l === level} busy={busy === `Tier ${l}`}
          onClick={() => run(`Tier ${l}`, () => api(`/plans/${planId}/packages/${wp.metadata.id}/complexity`, { level: l }), reload)}>{l[0].toUpperCase() + l.slice(1)}</Btn>)}
      </div>}
  </section>;
}

function StepDrawer({ pkg, wp, plan, planId, overrides, summaryId, reload, go, close }: {
  pkg: PackageSummary; wp?: WorkPackage; plan: any; planId: string; overrides: Overrides; summaryId: string; reload: () => void; go: (to: string) => void; close: () => void;
}) {
  const [harness, setHarness] = useState("");
  const { busy, run } = useAction();
  const [repositories] = useApi<{ id: string; name: string }[]>("/repositories");
  const repoName = (id: string) => repositories?.find(repo => repo.id === id)?.name ?? id;
  const ready = plan?.readiness?.find((r: any) => r.packageId === pkg.id);
  const attempts = (plan?.executions ?? []).filter((e: any) => e.workPackageId === pkg.id).sort((a: any, b: any) => a.attempt - b.attempt);
  const running = ["Running", "Provisioning", "Verifying"].includes(pkg.state);
  const waitsFor = (wp?.spec.dependencies ?? []).map((d: any) => plan?.packages.find((w: any) => w.metadata.id === d.package)?.spec.title ?? d.package);
  return <Drawer title={pkg.title} onClose={close}>
    <div className="stack">
      <div className="row gap wrap"><Badge tone={packageTone(pkg.state)}>{pkg.label}</Badge>{pkg.attempts > 0 && <span className="dim">{pkg.attempts} attempt{pkg.attempts > 1 ? "s" : ""}</span>}</div>
      {wp && <>
        <section><h4 style={{ marginTop: 0 }}>What it should do</h4><p>{wp.spec.objective}</p></section>
        <section><h4 style={{ marginTop: 0 }}>Where it may make changes</h4>
          <div className="col">{wp.spec.scope.writable.map((g: string) => <span key={g} className="mono">{g}</span>)}</div>
          {wp.spec.scope.protected.length > 0 && <p className="dim" style={{ marginTop: 6 }}>Off limits: {wp.spec.scope.protected.join(", ")}</p>}
        </section>
        <section><h4 style={{ marginTop: 0 }}>It is done when</h4>
          <div className="col">{wp.spec.acceptance.map((a: string) => <span key={a}>✓ {checkLabel(a)}</span>)}</div>
        </section>
      </>}
      {wp && <TierSection wp={wp} plan={plan} planId={planId} reload={reload} />}
      {wp && <StepSkills wp={wp} plan={plan} planId={planId} reload={reload} />}
      {wp && <StepTools wp={wp} />}
      {wp && <PublishSection planId={planId} pkgId={pkg.id} reload={reload} />}
      {waitsFor.length > 0 && <p className="muted">Waits for: {waitsFor.join(", ")}</p>}
      {ready && !ready.ready && pkg.state === "Planned" && <div className="warnbox">{ready.reasons.map((r: string) => <div key={r}>{r}</div>)}</div>}
      {attempts.length > 0 && <section><h4 style={{ marginTop: 0 }}>Attempts</h4>
        <Table rows={attempts} onRow={(e) => go(`work/${summaryId}/run?ex=${e.executionId}`)} cols={[
          { k: "attempt", h: "#" }, { k: "state", h: "Result", r: (e) => <Badge>{e.state}</Badge> },
          { k: "modelTier", h: "Tier", r: (e) => e.modelTier ? <span title={e.modelTier.ignored ?? `${e.harness}: ${e.modelTier.model ?? "default model"}${e.modelTier.effort ? `, effort ${e.modelTier.effort}` : ""}, from ${tierSourceWords(e.modelTier)}`}>
            {e.modelTier.tier}{e.modelTier.escalated ? " ↑" : ""}</span> : <span className="dim">—</span> },
          { k: "startedAt", h: "Started", r: (e) => time(e.startedAt) }, { k: "error", h: "Note", r: (e) => <span className="dim">{e.error ?? ""}</span> }]} />
      </section>}
      <section className="row gap wrap">
        <select aria-label="Agent for this step" value={harness} onChange={(e) => setHarness(e.target.value)} style={{ width: 180 }}>
          <option value="">Planned agent</option>{HARNESSES.map((h) => <option key={h}>{h}</option>)}
        </select>
        <Btn disabled={!plan?.approved || !ready?.ready || running} busy={busy === "Run this step"}
          onClick={() => run("Run this step", () => api(`/packages/${pkg.id}/dispatch`, { planId, harness: harness || overrides.harness || undefined, network: overrides.network || undefined, runnerId: overrides.runnerId || undefined, briefVariant: overrides.briefVariant }), () => { reload(); go(`work/${summaryId}/run`); })}>Run this step now</Btn>
        {wp && <Btn onClick={() => go(`environments?repo=${wp.spec.repositories[0]?.id}&plan=${planId}&wp=${pkg.id}`)}>Preview environment</Btn>}
      </section>
      {wp && <Disclosure summary="Details">
        <KV items={[
          ["Step ID", <span className="mono">{pkg.id}</span>],
          ["State", pkg.state],
          ...(wp.spec.repositories.length > 1
            ? [["Repositories", <>{wp.spec.repositories.map((r: any) => repoName(r.id)).join(" + ")} <span className="dim">· changed together in one shared workspace</span></>] as [string, React.ReactNode]]
            : [["Source", <>{repoName(wp.spec.repositories[0].id)} · {wp.spec.repositories[0].branch ?? "Pinned commit"}{wp.spec.repositories[0].folder ? " · " + wp.spec.repositories[0].folder : ""}</>] as [string, React.ReactNode]]),
          ["Target", wp.spec.target ? <>{repoName(wp.spec.target.repositoryId)}{wp.spec.target.branch ? " · " + wp.spec.target.branch : ""}</> : "Default delivery"],
          ["Agent", <>{wp.spec.execution.preferredHarness} <span className="dim">→ {wp.spec.execution.fallbackHarnesses.join(", ") || "none"}</span></>],
          ["Attempts / timeout", `${wp.spec.execution.maxAttempts} · ${wp.spec.execution.timeoutMinutes} min`],
          ["Capabilities", wp.spec.capabilities.join(", ")],
          ["Delivery", wp.spec.output === "report" ? "Verified findings report" : `${wp.spec.delivery.strategy}${wp.spec.delivery.approvalRequired ? " · approval required" : ""}`],
        ]} />
        {(wp.spec as any).agentSelection && <div className="note" style={{ marginTop: 10 }}><b>Agent selection:</b> {(wp.spec as any).agentSelection}</div>}
      </Disclosure>}
    </div>
  </Drawer>;
}

/** The Plan tab: the steps, an optional layered view, and the design notes behind them. */
export function PlanTab({ summary, plan, overrides, reload, go }: {
  summary: InitiativeSummary; plan: any; overrides: Overrides; reload: () => void; go: (to: string) => void;
}) {
  const [view, setView] = useState<"list" | "layers">("list");
  const [open, setOpen] = useState<string | null>(null);
  const { busy, run } = useAction();
  const packages = (plan?.packages ?? []) as WorkPackage[];
  const wpById = Object.fromEntries(packages.map(w => [w.metadata.id, w]));
  const sumById = Object.fromEntries(summary.packages.map(p => [p.id, p]));
  const ready = (id: string) => plan?.readiness?.find((r: any) => r.packageId === id);
  const knowledge = new Map<string, RepositoryKnowledgeRef>(packages.flatMap(work =>
    work.spec.repositoryKnowledge ? [[work.spec.repositoryKnowledge.id, work.spec.repositoryKnowledge]] : []));
  const scannerEvidence = plan?.solutionDesign.scannerEvidence as ExecutionPlan["solutionDesign"]["scannerEvidence"];
  const inventoryRefs = new Set(packages.flatMap(work => work.spec.checks?.expectedInventory ? [work.spec.checks.expectedInventory] : []));
  const openPkg = open ? sumById[open] : undefined;
  const whyWaiting = (p: PackageSummary) => {
    const r = ready(p.id);
    if (p.state === "Planned" && r && !r.ready && plan?.approved) return r.reasons[0] as string;
    const waits = (wpById[p.id]?.spec.dependencies ?? []).map((d: any) => wpById[d.package]?.spec.title ?? d.package);
    return p.state === "Planned" && waits.length ? `Starts after: ${waits.join(", ")}` : "";
  };

  if (!summary.planId) return <Card><Empty>This task has no plan yet. Use the button above to make one.</Empty></Card>;
  if (!plan) return <Card><Empty>Loading the plan…</Empty></Card>;
  return <div className="stack">
    <Card title={`Steps (${summary.packages.length})`} extra={summary.packages.length > 1 && <Segmented value={view} onChange={setView} options={[{ id: "list", label: "List" }, { id: "layers", label: "Layers", hint: "Steps in one layer may run in parallel when their areas do not overlap" }]} />}>
      {view === "list" ? <div className="list-rows flush">{summary.packages.map(p => {
        const wp = wpById[p.id]; const note = whyWaiting(p);
        return <button key={p.id} className="list-row as-btn" onClick={() => setOpen(p.id)} aria-label={`Open details for ${p.title}`}>
          <span className="grow"><b>{p.title}</b>{p.repository && <span className="chip repo-chip">{p.repository}</span>}
            <div className="muted">{firstSentence(wp?.spec.objective)}</div>
            {note && <div className="dim">{note}</div>}
          </span>
          {p.attempts > 1 && <span className="dim nowrap">{p.attempts} attempts</span>}
          {wp?.spec.complexity && <span className="chip nowrap" title={wp.spec.complexity.reason}>{wp.spec.complexity.level} tier</span>}
          <Badge tone={packageTone(p.state)}>{p.label}</Badge>
        </button>;
      })}</div>
      : <div className="canvas">{plan.layers.map((layer: string[], i: number) => (
        <div className="lane" key={i}>
          <div className="lane-h"><span>Layer {i + 1}</span><span>{layer.length} step{layer.length === 1 ? "" : "s"}</span></div>
          {layer.map(id => { const p = sumById[id]; const w = wpById[id]; if (!p) return null; return (
            <div key={id} className={`wp ${open === id ? "sel" : ""}`} onClick={() => setOpen(id)} role="button" tabIndex={0} onKeyDown={e => { if (e.key === "Enter") setOpen(id); }}>
              <div className="row between gap"><div className="wp-t" style={{ margin: 0 }}>{p.title}</div><Badge tone={packageTone(p.state)}>{p.label}</Badge></div>
              {w && w.spec.dependencies.length > 0 && <div className="dep">Starts after {w.spec.dependencies.map((d: any) => wpById[d.package]?.spec.title ?? d.package).join(", ")}</div>}
              {p.attempts > 0 && <div className="dep">{p.attempts} attempt{p.attempts > 1 ? "s" : ""}</div>}
            </div>); })}
        </div>))}
      </div>}
    </Card>

    {plan.conflicts.length > 0 && <div className="warnbox">
      <b>{plan.conflicts.length} overlap{plan.conflicts.length > 1 ? "s" : ""} between steps.</b> Steps that touch the same files run one after another.
      <Disclosure summary="Show the overlaps"><Table rows={plan.conflicts} cols={[{ k: "a", h: "Step A" }, { k: "b", h: "Step B" }, { k: "kind", h: "Kind" }, { k: "detail", h: "Detail" }]} /></Disclosure>
    </div>}

    <Card title="How it will be done">
      <p>{plan.solutionDesign.summary}</p>
      {plan.solutionDesign.decisions.length > 0 && <ul className="plain-list">{plan.solutionDesign.decisions.map((d: string) => <li key={d}>{d}</li>)}</ul>}
      {plan.solutionDesign.contracts.length > 0 && <><h4>Contracts to agree</h4>{plan.solutionDesign.contracts.map((contract: string) => <div key={contract} className="row gap" style={{ marginBottom: 6 }}>
        <span className="mono">{contract}</span>
        {plan.contractApprovals?.[contract] ? <Badge tone="done">Approved</Badge> : plan.approved ? <Btn small busy={busy === "Approve contract"}
          onClick={() => run("Approve contract", () => api(`/plans/${plan.id}/contracts/approve`, { contract }), reload)}>Approve contract</Btn> : <span className="dim">Approve the plan first</span>}
      </div>)}</>}
      {[...inventoryRefs].map(ref => <p key={ref}><a target="_blank" rel="noreferrer" href={`/api/artifacts/${ref.split("/").at(-1)}`}>Expected rehearsal inventory</a></p>)}
      {scannerEvidence && <Disclosure summary="Evidence behind each step">
        <ol className="stack" style={{ margin: 0, paddingLeft: 24 }}>
          {scannerEvidence.steps.map(step => <li key={step.title}>
            <h3>{step.title}</h3>
            <p>{step.action}</p>
            <p><strong>Done when</strong> {step.acceptance}</p>
            <ul>{step.evidence.map(source => {
              const params = new URLSearchParams({ tab: "scanners", repo: scannerEvidence.knowledge.repositoryId,
                rkp: scannerEvidence.knowledge.id, scanner: source.scannerId, evidence: source.evidenceId, path: source.path });
              return <li key={`${source.scannerId}:${source.path}:${source.evidenceId}`}>
                <a href={`#/registry?${params}`}>{source.label}</a> <span className="mono dim">{source.path}:{source.line}</span>
              </li>;
            })}</ul>
          </li>)}
        </ol>
      </Disclosure>}
      <PlanProfile plan={plan} initiativeId={summary.initiativeId} /> {/* wave2-B2 */}
      <PlanRoute plan={plan} initiativeId={summary.initiativeId} /> {/* wave3-B3 */}
      <Disclosure summary="Technical details">
        <div className="row gap wrap" style={{ marginBottom: 12 }}>
          <span className="chip">Planner: {plan.planner}</span><span className="chip">Revision {plan.revision}</span>
          <span className="chip">{plan.layers.length} layer{plan.layers.length === 1 ? "" : "s"}</span>
          {[...knowledge.values()].map(item => <a className="chip" key={item.id} href={`#/repositories?id=${item.repositoryId}&rkp=${item.id}`}>Repository knowledge · {item.commitSha.slice(0, 8)}</a>)}
          {plan.approved && <span className="chip">Approved{plan.approvedBy ? ` by ${plan.approvedBy}` : ""}</span>}
        </div>
        <PlannerPrompt plan={plan} />
        {plan.promptRefs?.length > 0 && <PlanRevisions initiativeId={summary.initiativeId} planId={plan.id} reload={reload}
          canReplan={!plan.approved && !(plan.executions ?? []).length} />}
        <pre className="code" style={{ maxHeight: 420 }}>{JSON.stringify(plan.packages, null, 2)}</pre>
      </Disclosure>
    </Card>

    {openPkg && <StepDrawer pkg={openPkg} wp={wpById[openPkg.id]} plan={plan} planId={plan.id} overrides={overrides} summaryId={summary.initiativeId} reload={reload} go={go} close={() => setOpen(null)} />}
  </div>;
}

