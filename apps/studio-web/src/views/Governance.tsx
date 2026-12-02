import React, { useState } from "react";
import { useApi, useEventStream } from "../hooks";
import { Badge, Card, Page, Table, Tabs } from "../ui";
import { Timeline } from "./timeline";

export function Governance() {
  const [policy] = useApi<any>("/policy");
  const [harn] = useApi<any>("/harnesses");
  const [type, setType] = useState("");
  const [hist] = useApi<any>(`/events?limit=300${type ? `&type=${type}` : ""}`, { deps: [type] });
  const { events: liveEvents, connected } = useEventStream("/api/events/stream");
  const [tab, setTab] = useState("ledger");
  const events = [...(hist?.events ?? []), ...liveEvents.filter((e) => (!type || e.eventType === type) && !(hist?.events ?? []).some((h: any) => h.eventId === e.eventId))];

  return (
    <Page title="Governance" subtitle="Policy, harness capability matrix and the append-only engineering event ledger.">
      <Tabs value={tab} onChange={setTab} tabs={[{ id: "ledger", label: "Event ledger" }, { id: "harness", label: "Harness matrix" }, { id: "policy", label: "Policy" }]} />
      {tab === "ledger" && <Card title={<>Engineering events <span className="dim" style={{ fontWeight: 400 }}>· {events.length} shown</span></>} extra={<div className="row gap"><span className="row gap dim" style={{ fontSize: 12 }}><span className={`dot ${connected ? "ok" : ""}`} />{connected ? "live" : "offline"}</span>
        <select value={type} onChange={(e) => setType(e.target.value)} style={{ width: 280 }}><option value="">All event types</option>{(hist?.catalog ?? []).map((t: string) => <option key={t}>{t}</option>)}</select></div>}>
        <Timeline events={events} max={640} />
      </Card>}
      {tab === "harness" && <Card pad={false}>
        <Table rows={Object.values(harn ?? {})} cols={[
          { k: "harness", h: "Harness", r: (h) => <b style={{ textTransform: "capitalize" }}>{h.harness}</b> },
          { k: "av", h: "Status", r: (h) => h.available ? <Badge tone="ok">available</Badge> : <><Badge tone="muted">unavailable</Badge><div className="dim" style={{ fontSize: 11.5 }}>{h.unsupportedReason}</div></> },
          { k: "int", h: "Integration", r: (h) => <>{h.integration.preferred}<div className="dim" style={{ fontSize: 11.5 }}>fallback: {h.integration.fallback ?? "—"}</div></> },
          { k: "s", h: "Session / events", r: (h) => <>{h.session}<div className="dim" style={{ fontSize: 11.5 }}>{h.eventTransport}</div></> },
          { k: "p", h: "Permissions / context", r: (h) => <>{h.permissions}<div className="dim" style={{ fontSize: 11.5 }}>{h.context}</div></> },
          { k: "sup", h: "Supports", r: (h) => <div className="row gap wrap">{Object.entries(h.supports ?? {}).map(([k, v]) => <span key={k} className={v ? "check-ok" : "dim"} style={{ fontSize: 12 }}>{v ? "✓" : "✗"} {k}</span>)}</div> },
          { k: "auth", h: "Auth", r: (h) => <span className="dim" style={{ fontSize: 11.5 }}>{h.auth?.ok ? "ok" : h.auth?.detail}</span> }]} />
      </Card>}
      {tab === "policy" && <Card title={`Policy ${policy?.metadata?.id ?? policy?.id ?? ""}`}><pre className="code" style={{ maxHeight: 640 }}>{JSON.stringify(policy, null, 2)}</pre></Card>}
    </Page>
  );
}
