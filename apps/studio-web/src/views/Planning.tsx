import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { Badge, Btn, Card, Empty, Field, KV, Page, Popover, Table, Tabs, humanState, time } from "../ui";
import type { ExecutionPlan, RepositoryKnowledgeRef, WorkPackage } from "../../../../packages/contracts/index.ts";

const HARNESSES = ["codex", "claude", "opencode", "pi", "fixture"];

export function Planning({ q, go }: { q: Record<string, string>; go: (to: string) => void }) {
  const [inits] = useApi<any[]>("/initiatives", { poll: 8000 });
  const [planId, setPlanId] = useState<string | null>(q.plan ?? null);
  useEffect(() => { if (!planId && inits?.length) setPlanId(inits.find((i) => i.planId)?.planId ?? null); }, [inits, planId]);
  const [plan, err, reload] = useApi<any>(planId ? `/plans/${planId}` : null, { poll: 2500 });
  const [sel, setSel] = useState<string | null>(null);
  const [tab, setTab] = useState(q.tab === "design" ? "design" : "canvas");
  const [harness, setHarness] = useState<string>("");
  const [network, setNetwork] = useState("");
  const [runnerId, setRunnerId] = useState("");
  const [inventory] = useApi<{ runners: { runnerId: string; status: string; declaredOnly?: boolean; executionUnavailable?: string }[] }>("/runners", { poll: 8000 });
  const [repositories] = useApi<{ id: string; name: string }[]>("/repositories");
  const [ov] = useApi<any>("/overview", { poll: 8000 });
  const { busy, run } = useAction();
  const ini = inits?.find((i) => i.planId === planId);

  if (!inits) return <Page title="Design & Planning"><Empty>Loading…</Empty></Page>;
  if (!planId) return <Page title="Design & Planning"><Card><Empty>No plans yet — start an initiative from the <a href="#/launchpad">Launchpad</a>.</Empty></Card></Page>;

  const wpById = Object.fromEntries((plan?.packages ?? []).map((w: any) => [w.metadata.id, w]));
  const ready = (id: string) => plan?.readiness?.find((r: any) => r.packageId === id);
  const state = (id: string) => plan?.states?.[id]?.state ?? "Planned";
  const wp = sel ? wpById[sel] : null;
  const execs = (id: string) => (plan?.executions ?? []).filter((e: any) => e.workPackageId === id).sort((a: any, b: any) => a.attempt - b.attempt);
  const anyReady = plan?.readiness?.some((r: any) => r.ready);
  const queued = (plan?.packages ?? []).some((w: any) => state(w.metadata.id) === "IntegrationQueued");
  const repoName = (id: string) => repositories?.find(repo => repo.id === id)?.name ?? id;
  const knowledge = new Map<string, RepositoryKnowledgeRef>((plan?.packages as WorkPackage[] | undefined ?? []).flatMap(work =>
    work.spec.repositoryKnowledge ? [[work.spec.repositoryKnowledge.id, work.spec.repositoryKnowledge]] : []));
  const scannerEvidence = plan?.solutionDesign.scannerEvidence as ExecutionPlan["solutionDesign"]["scannerEvidence"];
  const inventoryRefs = new Set((plan?.packages as WorkPackage[] | undefined)?.flatMap(work =>
    work.spec.checks?.expectedInventory ? [work.spec.checks.expectedInventory] : []) ?? []);

  return (
    <Page title="Design & Planning" subtitle={ini ? <>{ini.title} — <span className="dim">{plan?.solutionDesign.summary ?? ini.objective}</span></> : planId}
      actions={<>
        <select aria-label="Plan" value={planId} onChange={(e) => { setPlanId(e.target.value); setSel(null); }}>
          {inits.filter((i) => i.planId).map((i) => <option key={i.planId} value={i.planId}>{i.title}</option>)}
        </select>
        {plan && !plan.approved && <Btn kind="primary" busy={busy === "Approve plan"} onClick={() => run("Approve plan", () => api(`/plans/${planId}/approve`, { by: "studio-user" }), reload)}>Approve plan</Btn>}
        {plan?.approved && <Popover label={network || runnerId ? "Run settings •" : "Run settings"}>
          <Field label="Network access" hint="Only change this if a run is blocked or you need model access.">
            <select aria-label="Execution network policy" value={network} onChange={e => setNetwork(e.target.value)}>
              <option value="">Default (most restricted)</option><option value="approved-registry">Registry access (not enforced on native runs)</option><option value="approved-model-endpoints">Isolated model endpoints</option>
            </select>
          </Field>
          <Field label="Runner">
            <select aria-label="Execution runner" value={runnerId} onChange={e => setRunnerId(e.target.value)}>
              <option value="">Automatic</option>
              {(inventory?.runners ?? []).filter(runner => runner.status === "ready" && !runner.declaredOnly && !runner.executionUnavailable)
                .map(runner => <option key={runner.runnerId}>{runner.runnerId}</option>)}
            </select>
          </Field>
        </Popover>}
        {plan?.approved && <Btn kind="primary" disabled={!anyReady} busy={busy === "Dispatch ready packages"} onClick={() => run("Dispatch ready packages", () => api(`/plans/${planId}/dispatch-ready`, { network: network || undefined, runnerId: runnerId || undefined }), reload)}>Dispatch ready</Btn>}
        {queued && <Btn busy={busy === "Enqueue integration"} onClick={() => run("Enqueue integration", () => api("/integration/enqueue", { initiativeId: plan.initiativeId, planId }), () => go("integration"))}>Integrate</Btn>}
      </>}>
      {err && <div className="errbox">{err}</div>}
      {!plan ? <Empty>Loading plan…</Empty> : <>
        <div className="row gap wrap" style={{ marginBottom: 14 }}>
          <Badge tone={plan.approved ? "ok" : "warn"}>{plan.approved ? `approved${plan.approvedBy ? " by " + plan.approvedBy : ""}` : "awaiting approval"}</Badge>
          <span className="chip">planner: {plan.planner}</span><span className="chip">revision {plan.revision}</span>
          <span className="chip">{plan.packages.length} work package{plan.packages.length === 1 ? "" : "s"} · {plan.layers.length} layer{plan.layers.length === 1 ? "" : "s"}</span>
          {[...knowledge.values()].map(item => <a className="chip" key={item.id} href={`#/repositories?id=${item.repositoryId}&rkp=${item.id}`}>RKP · {item.commitSha.slice(0, 8)}</a>)}
          {plan.conflicts.length > 0 && <Badge tone="warn">{plan.conflicts.length} scope conflicts — serialised</Badge>}
        </div>
        {ov?.network?.remedy && (network === ov.network.remedy.network
          ? <div className="note" style={{ marginBottom: 16 }}>Running with trusted local access: no network limit is enforced on this machine. <a href="#" onClick={e => { e.preventDefault(); setNetwork(""); }}>Undo</a></div>
          : <div className="warnbox row gap between wrap" style={{ marginBottom: 16 }}>
              <span>{ov.network.remedy.plainText}</span>
              <Btn kind="primary" onClick={() => setNetwork(ov.network.remedy.network)}>Allow for this plan</Btn>
            </div>)}
        <Tabs value={tab} onChange={setTab} tabs={[{ id: "canvas", label: "Planning canvas" }, { id: "design", label: "Solution design" }, { id: "conflicts", label: `Conflicts (${plan.conflicts.length})` }, { id: "spec", label: "WorkPackage specs" }]} />
        {tab === "design" && <div className="grid g2">
          <Card title="Summary"><p>{plan.solutionDesign.summary}</p><h4>Components</h4><div className="row gap wrap">{plan.solutionDesign.components.map((c: string) => <span key={c} className="chip">{c}</span>)}</div>
            {[...inventoryRefs].map(ref => <p key={ref}><a target="_blank" rel="noreferrer" href={`/api/artifacts/${ref.split("/").at(-1)}`}>Expected rehearsal inventory</a></p>)}
          </Card>
          <Card title="Decisions & contracts"><ul style={{ margin: 0, paddingLeft: 18 }}>{plan.solutionDesign.decisions.map((d: string) => <li key={d}>{d}</li>)}</ul>{plan.solutionDesign.contracts.length > 0 && <><h4>Contracts</h4>{plan.solutionDesign.contracts.map((contract: string) => <div key={contract} className="row gap">
            <span className="mono">{contract}</span>
            {plan.contractApprovals?.[contract] ? <Badge tone="ok">approved</Badge> : plan.approved ? <Btn small busy={busy === "Approve contract"}
              onClick={() => run("Approve contract", () => api(`/plans/${planId}/contracts/approve`, { contract }), reload)}>Approve contract</Btn> : null}
          </div>)}</>}</Card>
        </div>}
        {tab === "design" && scannerEvidence && <Card title="Plan steps and scanner evidence">
          <ol className="stack" style={{ margin: 0, paddingLeft: 24 }}>
            {scannerEvidence.steps.map(step => <li key={step.title}>
              <h3>{step.title}</h3>
              <p>{step.action}</p>
              <p><strong>Acceptance</strong> {step.acceptance}</p>
              <ul>{step.evidence.map(source => {
                const params = new URLSearchParams({ tab: "scanners", repo: scannerEvidence.knowledge.repositoryId,
                  rkp: scannerEvidence.knowledge.id, scanner: source.scannerId, evidence: source.evidenceId, path: source.path });
                return <li key={`${source.scannerId}:${source.path}:${source.evidenceId}`}>
                  <a href={`#/registry?${params}`}>{source.label}</a> <span className="mono dim">{source.path}:{source.line}</span>
                </li>;
              })}</ul>
            </li>)}
          </ol>
        </Card>}
        {tab === "conflicts" && <Card pad={false}><Table rows={plan.conflicts} empty="No overlapping scopes." cols={[{ k: "a", h: "A" }, { k: "b", h: "B" }, { k: "kind", h: "Kind", r: (c) => <Badge tone="warn">{c.kind}</Badge> }, { k: "detail", h: "Detail" }]} /></Card>}
        {tab === "spec" && <Card><pre className="code" style={{ maxHeight: 640 }}>{JSON.stringify(plan.packages, null, 2)}</pre></Card>}
        {tab === "canvas" && <div className="grid g-side">
          <Card title="Dependency layers" extra={<span className="dim">Packages in one layer may run in parallel when scopes do not overlap</span>}>
            <div className="canvas">
              {plan.layers.map((layer: string[], i: number) => (
                <div className="lane" key={i}>
                  <div className="lane-h"><span>Layer {i + 1}</span><span>{layer.length} pkg</span></div>
                  {layer.map((id) => { const w = wpById[id]; const r = ready(id); const ex = execs(id); return (
                    <div key={id} className={`wp ${sel === id ? "sel" : ""}`} onClick={() => setSel(id)}>
                      <div className="row between"><span className="wp-id">{id}</span><Badge>{state(id)}</Badge></div>
                      <div className="wp-t">{w.spec.title}</div>
                      <div className="wp-meta"><span className="chip">{w.spec.type}</span><span className="chip">{w.spec.execution.preferredHarness}</span>{w.spec.skills.slice(0, 2).map((s: string) => <span className="chip" key={s}>{s}</span>)}</div>
                      {w.spec.dependencies.length > 0 && <div className="dep">⇠ {w.spec.dependencies.map((d: any) => `${d.package} (${d.condition})`).join(", ")}</div>}
                      {state(id) === "Planned" && r && !r.ready && <div className="dep warn">⏸ {r.reasons[0]}</div>}
                      {ex.length > 0 && <div className="dep">{ex.length} attempt{ex.length > 1 ? "s" : ""} · last {humanState(ex[ex.length - 1].state).toLowerCase()}</div>}
                    </div>); })}
                </div>))}
            </div>
          </Card>
          <div className="stack">
            {!wp ? <Card><Empty>Select a work package on the canvas.</Empty></Card> : <>
              <Card title={<><span className="mono" style={{ color: "var(--accent2)" }}>{wp.metadata.id}</span> {wp.spec.title}</>} extra={<Badge>{state(wp.metadata.id)}</Badge>}>
                <p className="muted" style={{ marginBottom: 10 }}>{wp.spec.objective}</p>
                <KV items={[
                  ["Source", <>{repoName(wp.spec.repositories[0].id)} · {wp.spec.repositories[0].branch ?? "Pinned commit"}
                    {wp.spec.repositories[0].folder ? " · " + wp.spec.repositories[0].folder : ""}</>],
                  ["Target", wp.spec.target ? <>{repoName(wp.spec.target.repositoryId)}
                    {wp.spec.target.branch ? " · " + wp.spec.target.branch : ""}</> : "Default delivery"],
                  ["Writable", <div className="col">{wp.spec.scope.writable.map((g: string) => <span key={g} className="mono">{g}</span>)}</div>],
                  ["Protected", <div className="col">{wp.spec.scope.protected.map((g: string) => <span key={g} className="mono dim">{g}</span>)}</div>],
                  ["Harness", <>{wp.spec.execution.preferredHarness} <span className="dim">→ {wp.spec.execution.fallbackHarnesses.join(", ") || "none"}</span></>],
                  ["Attempts / timeout", `${wp.spec.execution.maxAttempts} · ${wp.spec.execution.timeoutMinutes} min`],
                  ["Capabilities", wp.spec.capabilities.join(", ")],
                  ["Acceptance", <div className="col">{wp.spec.acceptance.map((a: string) => <span key={a}>✓ {a}</span>)}</div>],
                  ["Delivery", wp.spec.output === "report" ? "Verified findings report" : `${wp.spec.delivery.strategy}${wp.spec.delivery.approvalRequired ? " · approval required" : ""}`],
                ]} />
                {wp.spec.agentSelection && <div className="note" style={{ marginTop: 10 }}><b>Agent selection:</b> {wp.spec.agentSelection}</div>}
                {ready(wp.metadata.id) && !ready(wp.metadata.id).ready && state(wp.metadata.id) === "Planned" && <div className="warnbox" style={{ marginTop: 10 }}>{ready(wp.metadata.id).reasons.map((r: string) => <div key={r}>• {r}</div>)}</div>}
                <div className="row gap" style={{ marginTop: 12 }}>
                  <select value={harness} onChange={(e) => setHarness(e.target.value)} style={{ width: 150 }}><option value="">planned harness</option>{HARNESSES.map((h) => <option key={h}>{h}</option>)}</select>
                  <Btn kind="primary" disabled={!plan.approved || !ready(wp.metadata.id)?.ready || ["Running", "Provisioning"].includes(state(wp.metadata.id))} busy={busy === "Dispatch"} onClick={() => run("Dispatch", () => api(`/packages/${wp.metadata.id}/dispatch`, { planId, harness: harness || undefined, network: network || undefined, runnerId: runnerId || undefined }), (x: any) => { reload(); go(`cockpit?ex=${x.executionId}`); })}>Dispatch</Btn>
                  <Btn onClick={() => go(`environments?repo=${wp.spec.repositories[0]?.id}&plan=${planId}&wp=${wp.metadata.id}`)}>Preview environment</Btn>
                </div>
              </Card>
              <Card title="Attempts" pad={false}>
                <Table rows={execs(wp.metadata.id)} empty="Not dispatched yet." onRow={(e) => go(`cockpit?ex=${e.executionId}`)} cols={[
                  { k: "attempt", h: "#" }, { k: "harness", h: "Harness" }, { k: "state", h: "State", r: (e) => <Badge>{e.state}</Badge> },
                  { k: "startedAt", h: "Started", r: (e) => time(e.startedAt) }, { k: "error", h: "Note", r: (e) => <span className="dim">{e.error ?? ""}</span> }]} />
              </Card>
            </>}
          </div>
        </div>}
      </>}
    </Page>
  );
}
