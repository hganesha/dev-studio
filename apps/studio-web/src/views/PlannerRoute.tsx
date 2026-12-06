import React, { useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { Badge, Btn, Disclosure } from "../ui";
import type { ExecutionPlan, PlannerRoute, PlanPlannerRoute } from "../../../../packages/contracts/index";
import type { ModelConnectionsView } from "./ModelProviders";

/**
 * wave3-B3: planner routes. A project (or the workspace) chooses where its plans come from in Settings → Projects: an
 * installed agent over a read-only snapshot, as before, or a model connection's API with no tools. Before planning on an
 * API route, Work says where the snapshot goes and what is sent; a plan says which route and model it came from.
 */
const HARNESS_NAMES: Record<string, string> = { pi: "Pi", claude: "Claude Code", codex: "Codex" };
const API_NAMES: Record<string, string> = { openai: "Responses API", anthropic: "Messages API" };
const SOURCE_WORDS: Record<string, string> = { task: "the task", repository: "a repository", project: "the project", workspace: "the workspace",
  installation: "this installation", seed: "Studio's default", operator: "this server's operator" };

// names of the connections last loaded, so a saved route reads as a name wherever it is described
const names = new Map<string, string>();
function useConnections() {
  const [view] = useApi<ModelConnectionsView>("/model-connections");
  for (const c of view?.connections ?? []) names.set(c.id, c.name);
  return view;
}

/** A saved `plannerRoute` value in a few words. */
export function describePlannerRoute(value: PlannerRoute | null | undefined): string {
  if (!value || value.kind === "harness") return value?.harness ? `Installed agent: ${HARNESS_NAMES[value.harness] ?? value.harness}` : "An installed agent, on this machine";
  return `${names.get(value.connectionId) ?? value.connectionId} · ${value.model}${value.allowHarnessFallback ? ", then an installed agent if it fails" : ""}`;
}

interface TestResult { ok: boolean; sent: boolean; detail: string; reportedModel?: string; durationMs: number; origin: string; api: string }

/** The control a scope uses to choose its planning route, or to inherit one; with an API route, the model and a test. */
export function PlannerRouteSelect({ label, value, inherit, disabled, onChange }: { label: string; value: PlannerRoute | string; inherit: string; disabled?: boolean;
  onChange: (next: PlannerRoute | string) => void }) {
  const view = useConnections();
  const [tested, setTested] = useState<TestResult | null>(null);
  const { busy, run } = useAction();
  const route = typeof value === "string" ? undefined : value;
  const active = view?.connections.filter(c => c.state === "active") ?? [];
  const choice = !route ? inherit : route.kind === "harness" ? `harness:${route.harness ?? ""}` : `api:${route.connectionId}`;
  const bound = route?.kind === "api" ? view?.connections.find(c => c.id === route.connectionId) : undefined;
  const models = bound?.probe?.ok ? bound.probe.models : [];
  const pick = (next: string) => {
    setTested(null);
    if (next === inherit) return onChange(inherit);
    if (next.startsWith("harness:")) { const harness = next.slice(8); return onChange(harness ? { kind: "harness", harness: harness as any } : { kind: "harness" }); }
    const connection = view?.connections.find(c => c.id === next.slice(4));
    onChange({ kind: "api", connectionId: next.slice(4), model: connection?.probe?.ok ? connection.probe.models[0] ?? "" : "" });
  };
  const test = () => route?.kind === "api" && run("Test planning", () => api<TestResult>(`/model-connections/${route.connectionId}/test-planning`, { model: route.model }), setTested);
  return <div className="stack" style={{ gap: 8 }}>
    <select aria-label={label} disabled={disabled} value={choice} onChange={e => pick(e.target.value)}>
      <option value={inherit}>Use inherited default</option>
      <option value="harness:">An installed agent (Pi, Claude or Codex), on this machine</option>
      {Object.entries(HARNESS_NAMES).map(([id, name]) => <option key={id} value={`harness:${id}`}>Installed agent: {name}</option>)}
      {active.map(c => <option key={c.id} value={`api:${c.id}`}>{c.name} · {API_NAMES[c.provider] ?? c.provider}</option>)}
      {route?.kind === "api" && !active.some(c => c.id === route.connectionId) && <option value={choice}>{bound ? `${bound.name} (revoked)` : "A removed connection"}</option>}
    </select>
    {route?.kind === "api" && <div className="stack" style={{ gap: 8, paddingLeft: 12, borderLeft: "2px solid var(--line, transparent)" }}>
      {bound && <span className="dim">Plans go to {bound.baseUrl ?? view?.providers[bound.provider]?.baseUrl} ({API_NAMES[bound.provider]}), with the request and the snapshot's file list only. The model gets no tools.</span>}
      {models.length ? <select aria-label={`${label} model`} disabled={disabled} value={route.model} onChange={e => { setTested(null); onChange({ ...route, model: e.target.value }); }}>
        {[...new Set([...models, ...(route.model ? [route.model] : [])])].map(m => <option key={m} value={m}>{m}{models.includes(m) ? "" : " (not in the last test)"}</option>)}
      </select> : <span className="dim">Test this connection in Settings → Connections first, so Studio knows which models it can use.</span>}
      <label className="chk"><input type="checkbox" disabled={disabled} checked={!!route.allowHarnessFallback}
        onChange={e => onChange({ kind: "api", connectionId: route.connectionId, model: route.model, ...(e.target.checked && { allowHarnessFallback: true }) })} />
        <span>If the API fails, plan with an installed agent instead <span className="dim">· the snapshot then goes to that agent's provider</span></span></label>
      <div className="row gap wrap">
        <Btn small disabled={!route.model} busy={busy === "Test planning"} onClick={test}>Test planning</Btn>
        <span className="dim">Sends Studio's own sample request to {route.model || "the model"}: no project data.</span>
      </div>
      {tested && <div className={tested.ok ? undefined : "warnbox"} role="status">{tested.ok ? <Badge tone="done">Planning works</Badge> : <b>Planning did not work.</b>} {tested.detail}
        {tested.reportedModel && <span className="dim"> Answered by {tested.reportedModel}.</span>}{tested.sent ? <span className="dim"> {Math.round(tested.durationMs / 100) / 10} s.</span> : <span className="dim"> Nothing was sent.</span>}</div>}
    </div>}
  </div>;
}

interface RouteView {
  kind: "harness" | "api"; source: string; detail: string; harness?: string; off?: boolean; model?: string; allowHarnessFallback?: boolean; blocked?: string;
  connection?: { id: string; name: string; provider: string; providerLabel: string; origin: string; api: string };
  sends?: string[]; withheld?: string[];
}

/**
 * Before planning: where the snapshot goes and what is sent, when the route is a model API (or when it is blocked). An
 * installed agent plans on this machine, so nothing is shown for it. `path` is a task's or a project's planner-route.
 */
export function PlannerRouteNotice({ path }: { path: string }) {
  const [route] = useApi<RouteView>(path);
  if (!route || route.kind !== "api") return null;
  return <div className={route.blocked ? "warnbox stack" : "stack"} role="note" aria-label="Where planning sends this task" style={{ gap: 6 }}>
    <span>{route.blocked ? <><b>Planning cannot use its API route:</b> {route.blocked}.{route.allowHarnessFallback ? " An installed agent plans instead." : " The task is planned as one step."}</>
      : <><b>Planning sends this task to {route.connection?.name}</b> ({route.connection?.api} at <span className="mono">{route.connection?.origin}</span>), model <span className="mono">{route.model}</span>
        <span className="dim"> · chosen by {SOURCE_WORDS[route.source] ?? route.source}</span></>}</span>
    <Disclosure summary="What is sent">
      <ul style={{ margin: 0 }}>{(route.sends ?? []).map(s => <li key={s}>{s}</li>)}</ul>
      <ul style={{ margin: "6px 0 0" }} className="dim">{(route.withheld ?? []).map(s => <li key={s}>{s}</li>)}</ul>
    </Disclosure>
  </div>;
}

/** The plan's planning route: which API, connection and model it came from (asked and answered), or the installed agent. */
export function PlanRoute({ plan, initiativeId }: { plan: ExecutionPlan; initiativeId: string }) {
  useConnections();
  const r: PlanPlannerRoute | undefined = plan.plannerRoute;
  return <div className="stack" style={{ gap: 6, marginBottom: 12 }}>
    {r && <div><b>Planned by</b> · {r.kind === "api"
      ? <>{API_NAMES[r.provider ?? ""] ?? "a model API"} on {names.get(r.connectionId ?? "") ?? r.connectionId} at <span className="mono">{r.origin}</span>, model <span className="mono">{r.model}</span>
        {r.reportedModel && r.reportedModel !== r.model && <> (answered as <span className="mono">{r.reportedModel}</span>)</>}</>
      : <>installed agent {r.harness ?? ""}{r.connectionId && <> instead of {names.get(r.connectionId) ?? r.connectionId} · {r.model}</>}</>}
      <span className="dim"> · chosen by {SOURCE_WORDS[r.source] ?? r.source}</span>
      {r.fallbackReason && <div className="row gap wrap"><Badge tone="attention">{r.kind === "api" ? "Not used" : "Fell back"}</Badge><span className="dim">{r.fallbackReason}</span></div>}
    </div>}
    {!plan.approved && <PlannerRouteNotice path={`/initiatives/${encodeURIComponent(initiativeId)}/planner-route`} />}
  </div>;
}
