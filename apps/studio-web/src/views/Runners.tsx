import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useApi } from "../hooks";
import { ago, Badge, Bar, Card, Field, Page, Stat, Table } from "../ui";

export function Runners() {
  const [d] = useApi<any>("/runners", { poll: 5000 });
  const [inp, setInp] = useState({ concurrentAgents: 20, cpuPerAgent: 4, memoryPerAgentGB: 8, vmCpu: 16, vmMemoryGB: 64, reservedPct: 20 });
  const [est, setEst] = useState<any>(null);
  useEffect(() => { const t = setTimeout(() => api("/capacity/estimate", inp).then(setEst).catch(() => setEst(null)), 150); return () => clearTimeout(t); }, [inp]);
  const runners: any[] = d?.runners ?? [];
  const set = (k: keyof typeof inp) => (e: React.ChangeEvent<HTMLInputElement>) => setInp({ ...inp, [k]: Number(e.target.value) });
  const profile = (p: any) => setInp({ ...inp, cpuPerAgent: p.cpu, memoryPerAgentGB: p.memoryGB });

  return (
    <Page title="Runner Center" subtitle="Runner inventory, explicit lease reservations (not OS utilisation), fencing tokens and the §21 capacity estimator.">
      <div className="grid g4" style={{ marginBottom: 14 }}>
        <Stat label="Runners" value={runners.length} hint={`${runners.filter((r) => r.status === "ready").length} ready · ${runners.filter((r) => r.status === "offline").length} offline`} />
        <Stat label="Live (daemon / local)" value={runners.filter((r) => !r.declaredOnly).length} hint="others are declared pool members" />
        <Stat label="Reserved vCPU" value={runners.reduce((a, r) => a + (r.reserved?.cpu ?? 0), 0)} hint={`of ${runners.reduce((a, r) => a + r.capacity.cpu, 0)} total`} />
        <Stat label="Active leases" value={(d?.leases ?? []).filter((l: any) => l.status === "active").length} hint="fenced, TTL-bounded" />
      </div>
      <div className="grid g-side">
        <div className="stack">
          <Card title="Inventory" pad={false}>
            <Table rows={runners} cols={[
              { k: "runnerId", h: "Runner", r: (r) => <><b className="nowrap">{r.runnerId}</b><div className="dim nowrap" style={{ fontSize: 11.5 }}>{r.poolId}{r.declaredOnly ? " · declared" : " · live"}</div></> },
              { k: "status", h: "Status", r: (r) => <Badge>{r.status}</Badge> },
              { k: "rt", h: "Runtime / platform", r: (r) => <>{r.runtimes.join(", ")}<div className="dim" style={{ fontSize: 11.5 }}>{r.platform.os}-{r.platform.architecture}{r.hardwareCapabilities?.length ? " · " + r.hardwareCapabilities.join(",") : ""}</div></> },
              { k: "cpu", h: "vCPU reserved", w: "150px", r: (r) => <><Bar value={r.reserved?.cpu ?? 0} max={r.capacity.cpu} /><span className="dim" style={{ fontSize: 11.5 }}>{r.reserved?.cpu ?? 0} / {r.capacity.cpu}</span></> },
              { k: "mem", h: "Memory reserved", w: "150px", r: (r) => <><Bar value={r.reserved?.memoryGB ?? 0} max={r.capacity.memoryGB} tone="ok" /><span className="dim" style={{ fontSize: 11.5 }}>{r.reserved?.memoryGB ?? 0} / {r.capacity.memoryGB} GB</span></> },
              { k: "sec", h: "Security", r: (r) => <span className="dim">{r.securityProfiles.join(", ")}</span> },
              { k: "cost", h: "$/h", r: (r) => r.costPerHour?.toFixed(2) ?? "—" }, { k: "hb", h: "Heartbeat", r: (r) => <span className="dim">{r.declaredOnly ? "—" : ago(r.lastHeartbeat)}</span> }]} />
          </Card>
          <Card title="Leases" pad={false}>
            <Table rows={d?.leases ?? []} empty="No leases yet." cols={[
              { k: "leaseId", h: "Lease", r: (l) => <span className="mono">{l.leaseId}</span> }, { k: "executionId", h: "Execution", r: (l) => <a className="mono" href={`#/cockpit?ex=${l.executionId}`}>{l.executionId}</a> },
              { k: "runnerId", h: "Runner" }, { k: "fencingToken", h: "Fencing", r: (l) => <b>{l.fencingToken}</b> }, { k: "status", h: "Status", r: (l) => <Badge tone={l.status === "active" ? "run" : "muted"}>{l.status}</Badge> },
              { k: "expiresAt", h: "Expires", r: (l) => <span className="dim">{new Date(l.expiresAt).toLocaleTimeString()}</span> }]} />
          </Card>
          <Card title="Connect a runner daemon"><pre className="code">{`npm run runner -- --api http://<control-plane>:8080/api --pool build-farm --id builder-07\n# discovers platform, toolchains, container runtime & capacity → registers → heartbeats every 10s\n# SIGTERM drains gracefully (ready → draining → offline); missed heartbeats (45s) ⇒ offline`}</pre></Card>
        </div>
        <div className="stack">
          <Card title="Capacity estimator" extra={<span className="dim">§21.2</span>}>
            <div className="grid g2" style={{ gap: "0 12px" }}>
              <Field label="Concurrent agents"><input type="number" value={inp.concurrentAgents} onChange={set("concurrentAgents")} /></Field>
              <Field label="Reserved %"><input type="number" value={inp.reservedPct} onChange={set("reservedPct")} /></Field>
              <Field label="vCPU / agent"><input type="number" value={inp.cpuPerAgent} onChange={set("cpuPerAgent")} /></Field>
              <Field label="GB / agent"><input type="number" value={inp.memoryPerAgentGB} onChange={set("memoryPerAgentGB")} /></Field>
              <Field label="VM vCPU"><input type="number" value={inp.vmCpu} onChange={set("vmCpu")} /></Field>
              <Field label="VM memory GB"><input type="number" value={inp.vmMemoryGB} onChange={set("vmMemoryGB")} /></Field>
            </div>
            {est && <div className="grid g2" style={{ marginTop: 4 }}>
              <Stat label="Agents per VM" value={est.agentsPerVM} hint={`limited by ${est.limitingResource}`} />
              <Stat label="VMs required" value={est.vmsRequired} />
              <Stat label="Available slots" value={est.availableSlots} />
              <Stat label="Slot utilisation" value={`${est.slotUtilization}%`} hint={`usable ${est.usableCpu} vCPU / ${est.usableMem} GB per VM`} />
            </div>}
          </Card>
          <Card title="Workload profiles" pad={false}>
            <Table rows={Object.entries(d?.profiles ?? {}).map(([id, p]: any) => ({ id, ...p }))} onRow={profile} cols={[
              { k: "id", h: "Profile", r: (p) => <b>{p.id}</b> }, { k: "cpu", h: "vCPU" }, { k: "memoryGB", h: "GB" }, { k: "diskGB", h: "Disk" }]} />
            <p className="dim" style={{ padding: "6px 14px 12px", fontSize: 12 }}>Click a profile to load it into the estimator.</p>
          </Card>
        </div>
      </div>
    </Page>
  );
}
