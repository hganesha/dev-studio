import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useApi } from "../hooks";
import { ago, Badge, Bar, Card, Disclosure, Field, Glance, Loading, Page, plural, Stat, Table, Verdict } from "../ui";
import { runnerCounts, runnerEligibility, smallestWorkload } from "../runnerReadiness";
import { EligibilityBadge } from "../Eligibility";

function Usage({ r }: { r: any }) {
  return <div className="usage">
    <div><div className="usage-l"><span>vCPU</span><span>{r.reserved?.cpu ?? 0} / {r.capacity.cpu}</span></div><Bar value={r.reserved?.cpu ?? 0} max={r.capacity.cpu} /></div>
    <div><div className="usage-l"><span>Memory</span><span>{r.reserved?.memoryGB ?? 0} / {r.capacity.memoryGB} GB</span></div><Bar value={r.reserved?.memoryGB ?? 0} max={r.capacity.memoryGB} tone="ok" /></div>
  </div>;
}

function RunnerTable({ rows, smallest }: { rows: any[]; smallest?: { cpu: number; memoryGB: number } }) {
  return <div className="tbl-fit"><Table rows={rows} empty="None." cols={[
    { k: "runnerId", h: "Runner", r: (r) => <><b className="nowrap">{r.runnerId}</b><div className="sub">{r.declaredOnly ? "Declared, not connected" : `Connected · seen ${ago(r.lastHeartbeat)}`}{r.costPerHour != null ? ` · ${"$"}${r.costPerHour.toFixed(2)}/h` : ""}</div></> },
    // wave2-B5: one eligibility word from what the scheduler checks, with the reason under it
    { k: "status", h: "Can it run?", r: (r) => { const v = runnerEligibility(r, smallest); return <><EligibilityBadge verdict={v} /><div className="sub">{v.reason}</div></>; } },
    { k: "rt", h: "Runs on", r: (r) => <>{r.runtimes.join(", ")}<div className="sub" title={r.securityProfiles.join(", ")}>{r.platform.os}-{r.platform.architecture}{r.hardwareCapabilities?.length ? " · " + r.hardwareCapabilities.join(", ") : ""}</div></> },
    { k: "use", h: "In use", r: (r) => <Usage r={r} /> }]} /></div>;
}

export function Runners({ q = {} }: { q?: Record<string, string> }) {
  const [d] = useApi<any>("/runners", { poll: 5000 });
  const [inp, setInp] = useState({ concurrentAgents: 20, cpuPerAgent: 4, memoryPerAgentGB: 8, vmCpu: 16, vmMemoryGB: 64, reservedPct: 20 });
  const [est, setEst] = useState<any>(null);
  const [prof, setProf] = useState<string | null>("standard-implementation");
  useEffect(() => { const t = setTimeout(() => api("/capacity/estimate", inp).then(setEst).catch(() => setEst(null)), 150); return () => clearTimeout(t); }, [inp]);
  // until the inventory arrives there is nothing to count: "0 of 0 ready" would be a reading, not a placeholder
  if (!d) return <Page title="Runner Center" subtitle="Where agents can run, how much of it is in use, and a what-if for sizing."><Loading /></Page>;
  const runners: any[] = d.runners ?? [];
  const live = runners.filter((r) => !r.declaredOnly), declared = runners.filter((r) => r.declaredOnly);
  const counts = runnerCounts(runners);
  const leases: any[] = d?.leases ?? [];
  const activeLeases = leases.filter((l) => l.status === "active");
  const set = (k: keyof typeof inp) => (e: React.ChangeEvent<HTMLInputElement>) => { if (k === "cpuPerAgent" || k === "memoryPerAgentGB") setProf(null); setInp({ ...inp, [k]: Number(e.target.value) }); };
  const profiles = Object.entries(d?.profiles ?? {}).map(([id, p]: any) => ({ id, ...p }));
  const fits = est && est.agentsPerVM > 0 && est.vmsRequired != null;
  const smallest = smallestWorkload(d?.profiles);
  // wave2-B5: an attention link names one runner; it is pinned at the top with what it can do now and what to do about it
  const linked = q.runner ? runners.find((r) => r.runnerId === q.runner) : undefined;
  const linkedVerdict = linked && runnerEligibility(linked, smallest);

  return (
    <Page title="Runner Center" subtitle="Where agents can run, how much of it is in use, and a what-if for sizing.">
      <Glance items={[
        { value: counts.ready, label: `of ${plural(counts.connected, "connected runner")} ready${counts.offline ? `, ${counts.offline} offline` : ""}`,
          title: "Only live registrations that can take work now. Declared pool members are planned capacity and are counted under sizing." },
        { value: counts.connected, label: "connected now", title: "Runners with a live daemon or this machine." },
        { value: `${counts.reservedCpu} / ${counts.liveCpu}`, label: "vCPU reserved", title: "On connected runners only." },
        { value: activeLeases.length, label: activeLeases.length === 1 ? "run holds a lease" : "runs hold a lease" },
      ]} />
      {q.runner && <Card title={`Runner ${q.runner}`} className="pinned">
        {linkedVerdict ? <div className="stack" style={{ gap: 8 }}>
          <div className="row gap wrap"><EligibilityBadge verdict={linkedVerdict} /><span>{linkedVerdict.reason}</span></div>
          {linkedVerdict.state === "runner-offline" && <p className="dim" style={{ margin: 0 }}>Work placed on this runner waits until it is back. Restart its daemon with the command under Connect a runner, or cancel the waiting work and run it elsewhere.</p>}
          {linkedVerdict.state === "needs-setup" && <p className="dim" style={{ margin: 0 }}>Fix the runner, then its next heartbeat makes it eligible again.</p>}
          {linkedVerdict.state === "waiting-capacity" && <p className="dim" style={{ margin: 0 }}>Queued work starts as soon as an active lease below ends.</p>}
        </div> : <p style={{ margin: 0 }}>This runner is no longer registered. Work placed on it cannot continue there: cancel it and run it elsewhere.</p>}
      </Card>}
      <div className="grid g-side">
        <div className="stack">
          <Card title="Where agents can run" pad={false}>
            <RunnerTable rows={live} smallest={smallest} />
          </Card>
          <Card title="Leases" extra={<span className="dim">{activeLeases.length} active</span>}>
            <Disclosure open={activeLeases.length > 0} summary={`${plural(leases.length, "lease")}. Each reserves runner capacity for one run.`}>
              <div className="tbl-fit"><Table rows={leases} empty="No leases yet." cols={[
                { k: "executionId", h: "Run", r: (l) => <><a className="mono" href={`#/cockpit?ex=${l.executionId}`}>{l.executionId}</a><div className="sub mono" title="lease id and fencing token">{l.leaseId} · fencing {l.fencingToken}</div></> },
                { k: "runnerId", h: "Runner" }, { k: "status", h: "Status", r: (l) => <Badge tone={l.status === "active" ? "run" : "muted"}>{l.status === "active" ? "Running" : l.status}</Badge> },
                { k: "expiresAt", h: "Expires", r: (l) => <span className="dim">{new Date(l.expiresAt).toLocaleTimeString()}</span> }]} /></div>
            </Disclosure>
          </Card>
          <Card title="Connect a runner"><Disclosure summary="Command for a new runner daemon"><pre className="code">{`npm run runner -- --api http://<control-plane>:8080/api --pool build-farm --id builder-07\n# discovers platform, toolchains, container runtime & capacity → registers → heartbeats every 10s\n# SIGTERM drains gracefully (ready → draining → offline); missed heartbeats (45s) ⇒ offline`}</pre></Disclosure></Card>
        </div>
        <div className="stack">
          <Card title="How many VMs would I need?" extra={<span className="dim">what-if</span>}>
            {est && (fits
              ? <Verdict tone="neutral"><b>You'd need {plural(est.vmsRequired, "VM")}</b> to run {plural(inp.concurrentAgents, "agent")} at once. Each VM holds {est.agentsPerVM} (limited by {est.limitingResource === "cpu" ? "CPU" : "memory"}), which gives {est.availableSlots} slots, {est.slotUtilization}% used.</Verdict>
              : <Verdict tone="attention"><b>One agent doesn't fit on a VM this size.</b> Use a larger VM or give each agent less.</Verdict>)}
            {est && <div className="grid g2 stats-sm" style={{ gap: 12, marginTop: 12 }}>
              <Stat label="Agents per VM" value={est.agentsPerVM} hint={`limited by ${est.limitingResource}`} />
              <Stat label="VMs required" value={est.vmsRequired ?? "—"} />
              <Stat label="Available slots" value={est.availableSlots} />
              <Stat label="Slot utilisation" value={`${est.slotUtilization}%`} hint={`usable ${est.usableCpu} vCPU / ${est.usableMem} GB per VM`} />
            </div>}
            <div className="grid g2" style={{ gap: "0 12px", marginTop: 18 }}>
              <Field label="Agents at once"><input type="number" min={1} value={inp.concurrentAgents} onChange={set("concurrentAgents")} /></Field>
              <Field label="Kept free per VM (%)"><input type="number" min={0} max={90} value={inp.reservedPct} onChange={set("reservedPct")} /></Field>
              <Field label="vCPU per agent"><input type="number" min={1} value={inp.cpuPerAgent} onChange={set("cpuPerAgent")} /></Field>
              <Field label="Memory per agent (GB)"><input type="number" min={1} value={inp.memoryPerAgentGB} onChange={set("memoryPerAgentGB")} /></Field>
              <Field label="VM vCPU"><input type="number" min={1} value={inp.vmCpu} onChange={set("vmCpu")} /></Field>
              <Field label="VM memory (GB)"><input type="number" min={1} value={inp.vmMemoryGB} onChange={set("vmMemoryGB")} /></Field>
            </div>
            <div className="field-l" style={{ marginBottom: 8 }}>Start from a workload</div>
            <div className="pick-row" style={{ marginBottom: 16 }}>
              {profiles.map((p) => <button key={p.id} type="button" aria-pressed={prof === p.id} className={`pill-btn ${prof === p.id ? "on" : ""}`} title={`${p.cpu} vCPU · ${p.memoryGB} GB memory · ${p.diskGB} GB disk`}
                onClick={() => { setProf(p.id); setInp({ ...inp, cpuPerAgent: p.cpu, memoryPerAgentGB: p.memoryGB }); }}>{p.label ?? p.id}</button>)}
            </div>
            {declared.length > 0 && <Disclosure summary={`Planned capacity: ${plural(declared.length, "declared pool member")}`}>
              <p className="dim" style={{ marginTop: 0 }}>{declared.reduce((a, r) => a + r.capacity.cpu, 0)} vCPU configured in pools. Nothing is connected there yet, so none of it counts as ready.</p>
              <RunnerTable rows={declared} smallest={smallest} />
            </Disclosure>}
          </Card>
        </div>
      </div>
    </Page>
  );
}
