import { integrationLabels, type HarnessIntegrationId } from "../../../../packages/contracts/index";
import React, { useState } from "react";
import { useApi, useEventStream } from "../hooks";
import { Badge, Card, Disclosure, KV, Page, plural, Tabs } from "../ui";
import { Timeline } from "./timeline";
import { eventLabel } from "../eventLabels";

/** What a harness can do, in the order people ask about it. `hint` is the plain meaning shown on hover. */
const CAPABILITIES: { key: string; label: string; hint: string }[] = [
  { key: "approvals", label: "Approvals", hint: "Can stop and ask a person before an action. When off, anything not pre-approved is refused." },
  { key: "steer", label: "Steering", hint: "Accepts new instructions while it is working." },
  { key: "resume", label: "Native resume", hint: "Continues the provider's own session. When off, a resumed run restores the work from the portable checkpoint instead." },
  { key: "cancel", label: "Cancel", hint: "Can be stopped on request." },
  { key: "structuredEvents", label: "Events", hint: "Reports what it is doing as structured events." },
  { key: "mcp", label: "MCP", hint: "Can use MCP tool servers." },
];

const ROLES: [string, string][] = [["coding-agent", "Coding agent"], ["supervisor", "Supervisor"], ["integration-service", "Integration service"]];
const ACTIONS: [string, string][] = [
  ["readAssignedSource", "Read the assigned source"], ["editAssignedWorkspace", "Edit its own workspace"], ["accessOriginalWorkspace", "Touch your original checkout"],
  ["readOtherWorkspaces", "Read other workspaces"], ["executeBuild", "Run builds"], ["installDependencies", "Install dependencies"], ["localCommit", "Commit locally"],
  ["remotePush", "Push to a remote"], ["mergeProtected", "Merge protected branches"], ["createPR", "Open pull requests"], ["production", "Touch production"],
];
const RIGHT: Record<string, { label: string; tone: string }> = {
  allow: { label: "Allowed", tone: "done" }, deny: { label: "Denied", tone: "neutral" }, conditional: { label: "Conditional", tone: "attention" }, scoped: { label: "Within scope", tone: "done" },
  request: { label: "Needs approval", tone: "attention" }, authorized: { label: "If authorised", tone: "attention" }, controlled: { label: "Controlled", tone: "neutral" }, "separate-approval": { label: "Separate approval", tone: "attention" },
};
const list = (xs?: string[]) => (xs?.length ? xs.join(", ") : "none");

const integrationLabel = (id: HarnessIntegrationId | null) => id ? integrationLabels[id] : undefined;

export function HarnessMatrix({ harnesses }: { harnesses: any[] }) {
  return <Card pad={false}>
    <div className="card-body" style={{ paddingBottom: 4 }}>
      <p className="muted">Every harness can resume a run by restoring the portable checkpoint. “Native resume” means the provider continues its own session, which none of the current integrations do. Hover a column heading for what it means. “Approvals” is whether the harness can stop and ask a person.</p>
    </div>
    <div className="tbl-wrap tbl-fit"><table className="tbl">
      <thead><tr><th>Harness</th>{CAPABILITIES.map((c) => <th key={c.key} title={c.hint} style={{ textAlign: "center", whiteSpace: "normal" }}>{c.label}</th>)}</tr></thead>
      <tbody>{harnesses.map((h) => <React.Fragment key={h.harness}>
        <tr>
          <td><b style={{ textTransform: "capitalize" }}>{h.harness}</b> {h.available ? <Badge tone="ok">Available</Badge> : <Badge tone="muted">Not installed</Badge>}
            <div className="sub">{h.available ? `${h.version ?? ""} · ${integrationLabel(h.integration.active ?? h.integration.preferred)}` : h.unsupportedReason}</div></td>
          {CAPABILITIES.map((c) => <td key={c.key} style={{ textAlign: "center" }} title={c.hint}>
            {c.key === "mcp" ? (h.surfaces?.mcp?.declared ? "Upstream supports MCP · not attached by Studio" : "No MCP support declared") :
              h.supports?.[c.key] ? <span className="check-ok" aria-label="yes">✓</span> : <span className="dim" aria-label="no">—</span>}</td>)}
        </tr>
        <tr><td colSpan={CAPABILITIES.length + 1} style={{ borderTop: 0, paddingTop: 0 }}>
          {h.limitations?.length > 0 && <ul className="limits" aria-label={`${h.harness} limitations`}>{h.limitations.map((l: string) => <li key={l}>{l}</li>)}</ul>}
          <Disclosure summary={<span className="sub">Integration details</span>}>
            <KV items={[["Preferred", integrationLabel(h.integration.preferred)], ["Running through", integrationLabel(h.integration.active) ?? "not available"], ["Fallback", integrationLabel(h.integration.fallback) ?? "—"],
              ["Session and events", `${h.session} · ${h.eventTransport}`], ["Permissions", h.permissions], ["Instructions", h.context], ["Models", h.modelSelection],
              ["Sign-in", h.auth?.ok ? "OK" : h.auth?.detail ?? "—"]]} />
          </Disclosure>
        </td></tr>
      </React.Fragment>)}</tbody>
    </table></div>
  </Card>;
}

function PolicyView({ policy }: { policy: any }) {
  if (!policy) return <Card><div className="empty">Loading policy…</div></Card>;
  return <div className="stack">
    <Card title={`Policy ${policy.id ?? ""}`} extra={policy.revision && <span className="dim">revision {policy.revision}</span>}>
      <KV items={[
        ["Network", <>Restricted by default. Allowed profiles: {list(policy.allowedNetworkProfiles)}.</>],
        ["Privileged containers", policy.denyPrivileged ? "Denied" : "Allowed"],
        ["Inferred requirements", policy.inferredRequiresApproval ? "A person has to approve them" : "Installed without approval"],
        ["Needs approval", `Categories: ${list(policy.requireApprovalCategories)}`],
        ["Components usable at stage", list(policy.allowLifecycles)],
        ["Blocked capabilities", list(policy.deniedCapabilities)],
        ["This machine", policy.trustedLocalNative ? "Trusted for local native runs" : "Not trusted for native runs"],
      ]} />
    </Card>
    {policy.access && <Card title="Who may do what" pad={false}>
      <div className="tbl-fit"><table className="tbl">
        <thead><tr><th>Action</th>{ROLES.map(([id, label]) => policy.access[id] && <th key={id}>{label}</th>)}</tr></thead>
        <tbody>{ACTIONS.map(([key, label]) => <tr key={key}><td>{label}</td>{ROLES.map(([id]) => policy.access[id] && (() => { const r = RIGHT[policy.access[id][key]] ?? { label: String(policy.access[id][key] ?? "—"), tone: "neutral" }; return <td key={id}><Badge tone={r.tone}>{r.label}</Badge></td>; })())}</tr>)}</tbody>
      </table></div>
    </Card>}
    <Card><Disclosure summary="Raw policy (JSON)"><pre className="code" style={{ maxHeight: 640 }}>{JSON.stringify(policy, null, 2)}</pre></Disclosure></Card>
  </div>;
}

export function Governance() {
  const [policy] = useApi<any>("/policy");
  const [harn] = useApi<any>("/harnesses");
  const [type, setType] = useState("");
  const [hist] = useApi<any>(`/events?limit=300${type ? `&type=${type}` : ""}`, { deps: [type] });
  const { events: liveEvents, connected } = useEventStream("/api/events/stream");
  const [tab, setTab] = useState("harness");
  const events = [...(hist?.events ?? []), ...liveEvents.filter((e) => (!type || e.eventType === type) && !(hist?.events ?? []).some((h: any) => h.eventId === e.eventId))];
  const harnesses = Object.values(harn ?? {}) as any[];

  return (
    <Page title="Governance" subtitle="What each coding harness can and cannot do, what policy allows, and the record of everything that happened.">
      <Tabs value={tab} onChange={setTab} tabs={[{ id: "harness", label: `Harnesses${harnesses.length ? ` (${harnesses.filter((h) => h.available).length} of ${harnesses.length} available)` : ""}` }, { id: "policy", label: "Policy" }, { id: "ledger", label: "Event ledger" }]} />
      {tab === "harness" && <HarnessMatrix harnesses={harnesses} />}
      {tab === "policy" && <PolicyView policy={policy} />}
      {tab === "ledger" && <Card title={<>Everything recorded <span className="dim" style={{ fontWeight: 400 }}>· {plural(events.length, "event")} shown</span></>} extra={<div className="row gap"><span className="row gap dim" style={{ fontSize: 12 }}><span className={`dot ${connected ? "ok" : ""}`} />{connected ? "Live" : "Not live"}</span>
        <select aria-label="Event type" value={type} onChange={(e) => setType(e.target.value)} style={{ width: 240 }}><option value="">All event types</option>{(hist?.catalog ?? []).map((t: string) => <option key={t} value={t}>{eventLabel(t)}</option>)}</select></div>}>
        <div className="ledger"><Timeline events={events} max={640} /></div>
      </Card>}
    </Page>
  );
}
