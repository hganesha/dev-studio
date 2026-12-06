import React, { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { previewEligibility, type RunnerDetail } from "../runnerReadiness";
import { approxDuration, Badge, Btn, Card, Copy, Disclosure, Empty, Field, KV, Page, plural, Segmented, short, Table, Tabs, Verdict } from "../ui";

type Preset = { id: string; label: string; hint: string; capabilities: string[]; skills: string[]; scope: string[]; wpType?: string };
const PRESETS: Preset[] = [
  { id: "repo", label: "Whole repository", hint: "Every declared ecosystem", capabilities: ["git.local", "studio.capabilities"], skills: [], scope: ["**"] },
  { id: "backend", label: "Backend service", hint: "Java · Maven · JUnit · Postgres", capabilities: ["git.local", "studio.capabilities", "build.maven", "testing.junit", "database.postgresql"], skills: ["java.service.implementation"], scope: ["services/**"] },
  { id: "frontend", label: "Frontend app", hint: "React · Node · pnpm", capabilities: ["git.local", "studio.capabilities", "package.pnpm"], skills: ["frontend.react.implementation"], scope: ["apps/**"] },
  { id: "react-java", label: "React / Java full-stack", hint: "Node 22 · Java 21 · Maven · pnpm · Postgres · Redis", capabilities: ["git.local", "studio.capabilities", "build.maven", "package.pnpm", "database.postgresql", "cache.redis"], skills: [], scope: ["apps/**", "services/**"] },
  { id: "e2e", label: "E2E browser", hint: "Playwright · Chromium · 8/16", capabilities: ["git.local", "studio.capabilities", "build.maven", "database.postgresql"], skills: ["testing.browser"], scope: ["e2e/**"], wpType: "e2e" },
];
const HARNESSES = [
  { id: "codex", label: "Codex", hint: "App Server / exec --json" }, { id: "claude", label: "Claude Code", hint: "Agent SDK / stream-json" },
  { id: "opencode", label: "OpenCode", hint: "Server / SDK" }, { id: "pi", label: "Pi", hint: "SDK / RPC" }, { id: "fixture", label: "Fixture", hint: "Deterministic conformance agent" },
];
const NETWORKS: [string, string][] = [["restricted", "Restricted (default)"], ["approved-registry", "Approved package registries only"], ["approved-model-endpoints", "Approved model endpoints only"], ["open", "Open"]];
const RUNTIME_NAME: Record<string, string> = { "vmss-docker": "a Linux VM scale set with Docker", "dedicated-vm": "a dedicated VM", native: "this machine (local runner)" };
const LAYERS: { id: string; label: string; match: (n: any) => boolean }[] = [
  { id: "base", label: "1 · Base image", match: (n) => n.category === "os" },
  { id: "toolchain", label: "2 · Toolchains", match: (n) => ["runtime", "build", "compiler", "toolchain", "package"].includes(n.category) },
  { id: "services", label: "3 · Services", match: (n) => n.category === "service" },
  { id: "app", label: "4 · App dependencies", match: () => false },
  { id: "harness", label: "5 · Harness", match: (n) => n.category === "harness" },
  { id: "cap", label: "6 · Capability bindings", match: (n) => n.componentId.startsWith("capability.") || n.category === "capability" },
  { id: "security", label: "7 · Security", match: (n) => n.category === "security" },
  { id: "hydrate", label: "8 · Tools & hydration", match: (n) => ["utility", "library", "testing", "browser", "sdk", "cli"].includes(n.category) },
];

export function EnvironmentCenter({ q, go }: { q: Record<string, string>; go: (to: string) => void }) {
  const [repos] = useApi<any[]>("/repositories");
  const [envs, , reloadEnvs] = useApi<any[]>("/environments", { poll: 5000 });
  const [inventory] = useApi<{ runners: RunnerDetail[] }>("/runners", { poll: 8000 });
  const [repoId, setRepoId] = useState<string>(q.repo ?? "");
  const [preset, setPreset] = useState<string>(q.wp ? "wp" : "react-java");
  const [harness, setHarness] = useState("codex");
  const [isolation, setIsolation] = useState<"standard" | "dedicated">("standard");
  const [network, setNetwork] = useState("restricted");
  const [approvals, setApprovals] = useState<string[]>([]);
  const [extraCaps, setExtraCaps] = useState("");
  const [result, setResult] = useState<any>(null);
  const [tab, setTab] = useState("components");
  const [artifact, setArtifact] = useState(0);
  const [expandCap, setExpandCap] = useState("runtime.python");
  const { busy, run } = useAction();

  useEffect(() => { if (!repoId && repos?.length) setRepoId((repos.find((r) => r.name === "customer-platform") ?? repos[0]).id); }, [repos, repoId]);
  const p = PRESETS.find((x) => x.id === preset);
  const body = useMemo(() => ({
    repositoryId: repoId, harness, isolation, network, approvals,
    ...(preset === "wp" ? { planId: q.plan, workPackageId: q.wp } : { capabilities: [...(p?.capabilities ?? []), ...extraCaps.split(",").map((s) => s.trim()).filter(Boolean)], skills: p?.skills, scope: p?.scope, wpType: p?.wpType }),
  }), [repoId, harness, isolation, network, approvals, preset, extraCaps, q.plan, q.wp, p]);

  const compile = () => run("Compile environment", () => api("/environments/compile", body), setResult);
  // wave2-B5: the planner's capacity and status reasons go stale when a runner changes, so a change in the inventory recompiles too
  const runnerState = (inventory?.runners ?? []).map(r => `${r.runnerId}:${r.status}:${r.executionUnavailable ?? ""}:${r.reserved?.cpu ?? 0}:${r.reserved?.memoryGB ?? 0}`).join("|");
  useEffect(() => { if (repoId) void api("/environments/compile", body).then(setResult).catch(() => setResult(null)); }, [body, repoId, runnerState]);

  const nodes = result?.graph?.nodes ?? [];
  const pp = result?.physicalPlan, lp = result?.logicalPlan;
  const spec = result ? JSON.stringify({ environmentPlan: lp, lock: result.lock, runtime: pp && { runtime: pp.runtime, runner: pp.runnerId, pool: pp.poolId, imageKey: pp.imageKey, dependencyCacheKey: pp.dependencyCacheKey, reuse: pp.reuseStrategy, resources: pp.resources }, policy: result.policy && { allowed: result.policy.allowed, decisions: result.policy.decisions } }, null, 2) : "";
  const repo = repos?.find((r) => r.id === repoId);

  const harnessName = HARNESSES.find((h) => h.id === harness)?.label ?? harness;
  const pending: any[] = result?.graph?.pendingApprovals ?? [];
  const ready = result?.status === "compiled" && !!pp;
  // wave2-B5: the preview may pick a declared pool member: that compiles, but only a live registration can run it now. Judge every
  // candidate the way dispatch would and say which of the four it is.
  const eligible = previewEligibility(result, inventory?.runners ?? []);
  const where = eligible.runnerId && eligible.state !== "needs-setup" ? pp?.candidates.find((c: any) => c.runnerId === eligible.runnerId) : undefined;
  const runsOn = where ? `${RUNTIME_NAME[where.runtime] ?? where.runtime}${where.runnerId !== pp?.runnerId ? ` (${where.runnerId})` : ""}` : pp && (RUNTIME_NAME[pp.runtime] ?? pp.runtime);
  const runnerLink = eligible.runnerId && <a href={`#/runners?runner=${encodeURIComponent(eligible.runnerId)}`}>Open {eligible.runnerId} in Runner Center</a>;
  const profileLabel = preset === "wp" ? `${q.wp} from the plan` : p?.label ?? preset;

  return (
    <Page title="Environment Center" subtitle="Preview the environment an agent would run in. Nothing is started."
      actions={<><Btn busy={busy === "Compile environment"} onClick={compile} disabled={!repoId}>Recompile</Btn>{spec && <Copy text={spec} label="Copy proposed environment specification" />}</>}>
      <div className="grid g-side-l">
        <div className="stack">
          <Card title="What to preview">
            <Field label="Repository"><select value={repoId} onChange={(e) => setRepoId(e.target.value)}>{(repos ?? []).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select></Field>
            {repo?.profile && <p className="dim" style={{ margin: "-6px 0 14px", fontSize: 12.5 }}>{repo.profile.summary}</p>}
            <Field label="Environment profile" hint={preset === "wp" ? "Exact work-package requirements" : p?.hint}>
              <select value={preset} onChange={(e) => setPreset(e.target.value)}>
                {q.wp && <option value="wp">{q.wp} (from plan)</option>}
                {PRESETS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
              </select>
            </Field>
            <Disclosure summary={<>More options <span className="dim">· {harnessName} · {isolation} · {NETWORKS.find(([id]) => id === network)?.[1] ?? network}</span></>}>
              <Field label="Coding harness" hint={HARNESSES.find((h) => h.id === harness)?.hint}>
                <select value={harness} onChange={(e) => setHarness(e.target.value)}>{HARNESSES.map((h) => <option key={h.id} value={h.id}>{h.label}</option>)}</select>
              </Field>
              <Field label="Isolation"><Segmented value={isolation} onChange={setIsolation} options={[{ id: "standard", label: "Standard", hint: "Shared VMSS + container isolation" }, { id: "dedicated", label: "Dedicated", hint: "Dedicated VM per execution" }]} /></Field>
              <Field label="Network access"><select value={network} onChange={(e) => setNetwork(e.target.value)}>{NETWORKS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></Field>
              {preset !== "wp" && <Field label="Additional capabilities" hint="Comma separated, e.g. runtime.python, broker.kafka"><input value={extraCaps} onChange={(e) => setExtraCaps(e.target.value)} placeholder="capability ids" /></Field>}
            </Disclosure>
          </Card>
        </div>

        <div className="stack">
          {!result ? <Card><Empty>{repoId ? "Compiling…" : "Select a repository."}</Empty></Card> : <>
            {pending.length > 0 && <div className="warnbox">
              <b>{plural(pending.length, "requirement")} need{pending.length === 1 ? "s" : ""} your approval.</b> They were inferred from the repository and are never installed automatically.
              {pending.map((a: any) => <label key={a.capability} className="chk"><input type="checkbox" checked={approvals.includes(a.capability)} onChange={(e) => setApprovals(e.target.checked ? [...approvals, a.capability] : approvals.filter((x) => x !== a.capability))} /><span className="mono">{a.capability}</span> <span className="dim">{a.reason ?? a.classification}</span></label>)}
            </div>}
            {ready && !inventory ? <Verdict tone="neutral"><b>Compiled.</b> Checking whether a connected runner can take it now…</Verdict>
              : eligible.state === "can-run" ? <Verdict tone="done"><b>Can run now.</b> {harnessName} working on {repo?.name ?? "this repository"} ({profileLabel}) would run on {runsOn}: {pp.resources.cpu} vCPU, {pp.resources.memoryGB} GB memory, {pp.resources.diskGB} GB disk.{where?.runnerId === pp.runnerId ? ` Setting it up takes ${approxDuration(pp.estimatedProvisioningSeconds)}.` : ""}</Verdict>
              : eligible.state === "waiting-capacity" ? <Verdict tone="neutral"><b>Waiting for capacity.</b> It compiles, and {harnessName} working on {repo?.name ?? "this repository"} ({profileLabel}) would run on {runsOn}: {pp.resources.cpu} vCPU, {pp.resources.memoryGB} GB memory. {eligible.reason} {runnerLink}</Verdict>
              : eligible.state === "runner-offline" ? <Verdict tone="neutral"><b>Configured, runner offline.</b> It compiles, and {harnessName} working on {repo?.name ?? "this repository"} ({profileLabel}) would run on {runsOn}: {pp.resources.cpu} vCPU, {pp.resources.memoryGB} GB memory. Nothing can run there now. {eligible.reason} <a href="#/runners">Connect a runner</a></Verdict>
              : <Verdict tone="attention"><b>Needs setup.</b> {result.status === "compiled" ? "No runner can run this environment as it stands." : "This environment can't be built as configured."}
                {result.blockedReasons?.length > 0 ? <ul className="limits" style={{ fontSize: 14, color: "var(--text)" }}>{result.blockedReasons.map((r: string) => <li key={r}>{r}</li>)}</ul>
                  : <> Closest: {eligible.reason} {runnerLink}</>}</Verdict>}
            <div className="muted" style={{ fontSize: 14 }}>{nodes.length} components from {plural(result.requirements.length, "requirement")}. {pp && pp.runnerId !== "unbound" ? <>The planner's first choice is <span className="mono">{pp.runnerId}</span>. </> : null}Nothing has been provisioned.</div>

            <Card>
              <Disclosure summary={<>How it is built <span className="dim">· layers, requirements, runtime options, artifacts, lock and specification</span></>}>
                <div className="tabs-wrap"><Tabs value={tab} onChange={setTab} tabs={[{ id: "components", label: `Layers (${nodes.length})` }, { id: "requirements", label: `Requirements (${result.requirements.length})` }, { id: "runtime", label: "Runtime options" }, { id: "artifacts", label: "Artifacts" }, { id: "lock", label: "Lock & policy" }, { id: "spec", label: "Specification" }]} /></div>
                {tab === "components" && <div>
                  {LAYERS.map((L) => { const ns = nodes.filter(L.match); const lockfiles = L.id === "app" ? result.lock?.applicationLockfileDigests ?? [] : [];
                    return <div key={L.id} className="env-layer"><div className="env-layer-n">{L.label}</div><div>
                      {ns.map((n: any) => <div key={n.componentId} className={`comp ${n.category === "service" ? "svc" : ""}`} title={`${n.reasons.map((r: any) => `${r.source.kind}:${r.source.path ?? r.source.ref}`).join(", ")}`}><b>{n.componentId}</b><span>{n.resolvedVersion} · {n.reasons[0]?.source.kind}</span></div>)}
                      {lockfiles.map((l: any) => <div key={l.path} className="comp"><b>{l.path}</b><span>{short(l.digest)} · delegated to native PM</span></div>)}
                      {L.id === "app" && !lockfiles.length && <span className="dim">Delegated to native package managers at hydration (no lockfiles detected)</span>}
                      {L.id === "security" && lp && <span className="dim"> {lp.security.profile} · network {lp.security.network} · secrets {lp.security.secrets} · {lp.security.privileged ? "privileged" : "unprivileged"}</span>}
                      {!ns.length && !["app", "security"].includes(L.id) && <span className="dim">—</span>}
                    </div></div>; })}
                  {result.graph.warnings?.length > 0 && <div className="note" style={{ marginTop: 10 }}>{result.graph.warnings.map((w: string) => <div key={w}>{w}</div>)}</div>}
                  {result.graph.conflicts?.length > 0 && <div className="errbox" style={{ marginTop: 10 }}>{result.graph.conflicts.map((c: any, i: number) => <div key={i}><b>{c.kind}</b> {c.capability ?? ""}: {c.message ?? c.detail} {c.resolutionOptions?.length ? <span className="dim">— options: {c.resolutionOptions.join(" · ")}</span> : null}</div>)}</div>}
                </div>}
                {tab === "requirements" && <div className="tbl-fit"><Table rows={result.requirements} cols={[
                  { k: "capability", h: "Capability", r: (r) => <><span className="mono">{r.capability}</span><div className="sub mono">{r.versionConstraint ?? r.constraint ?? "any version"}</div></> },
                  { k: "src", h: "Found in", r: (r) => <><Badge tone="info">{r.source.kind}</Badge><div className="sub mono">{r.source.path ?? r.source.ref}</div></> },
                  { k: "classification", h: "Status", r: (r) => <Badge>{r.classification}</Badge> }]} /></div>}
                {tab === "runtime" && pp && <div className="tbl-fit"><Table rows={pp.candidates} cols={[
                  { k: "runnerId", h: "Runner", r: (c) => <><b>{c.runnerId}</b>{c.runnerId === pp.runnerId && <> <Badge tone="ok">selected</Badge></>}<div className="sub">{c.runtime}</div></> },
                  { k: "eligible", h: "Fit", r: (c) => c.eligible ? <><span className="check-ok nowrap">✓ eligible</span><div className="sub">score {(c.score ?? 0).toFixed(1)}</div></> : <span className="check-bad">✗ not eligible</span> },
                  { k: "why", h: "Why", r: (c) => c.eligible ? <span className="dim mono">{Object.entries(c.breakdown ?? {}).map(([k, v]) => `${k} ${Number(v).toFixed(0)}`).join(" · ")}</span> : <span className="dim">{c.rejections.join("; ")}</span> }]} /></div>}
                {tab === "runtime" && !pp && <Empty>No physical plan. Resolve the blocking reasons first.</Empty>}
                {tab === "artifacts" && pp && <div>
                  <div className="row gap wrap" style={{ marginBottom: 10 }}>{pp.artifacts.map((a: any, i: number) => <Btn small key={a.name} kind={artifact === i ? "primary" : "default"} onClick={() => setArtifact(i)}>{a.name}</Btn>)}<span className="grow" />{pp.artifacts[artifact] && <Copy text={pp.artifacts[artifact].content} />}</div>
                  <pre className="code" style={{ maxHeight: 520 }}>{pp.artifacts[artifact]?.content}</pre>
                  <p className="dim" style={{ marginTop: 8, fontSize: 12 }}>Images never contain source code, prompts or credentials. Those are added at runtime through brokered, short-lived bindings.</p>
                </div>}
                {tab === "lock" && <div className="stack">
                  <div><h4 style={{ marginTop: 0 }}>Environment lock</h4>{result.lock ? <KV items={[["Digest", <span className="mono">{result.lock.environmentDigest}</span>], ["Compiler", result.lock.compilerVersion], ["Registry", result.lock.registryRevision], ["Base image", <span className="mono">{short(result.lock.baseImageDigest, 20)}</span>], ["Policy", result.lock.policyDecisionRef], ["Components", result.lock.components.length], ...(pp ? [["Image", <span className="mono" title={pp.imageKey}>{short(pp.imageKey)} · {pp.cacheStatus} · {pp.reuseStrategy}</span>] as [string, React.ReactNode]] : [])]} /> : <Empty>No lock (blocked)</Empty>}</div>
                  <div><h4>Policy decisions</h4>{result.policy?.decisions.map((d: any, i: number) => <div key={i} style={{ marginBottom: 6 }}><Badge>{d.effect}</Badge> <span className="mono">{d.rule}</span> <span className="dim">{d.subject}: {d.reason}</span></div>)}</div>
                </div>}
                {tab === "spec" && <div><div className="row between" style={{ marginBottom: 8 }}><span className="dim">Environment plan, lock and runtime binding</span><Copy text={spec} /></div><pre className="code" style={{ maxHeight: 560 }}>{spec}</pre></div>}
              </Disclosure>
            </Card>
          </>}

          <Card title="Environments from runs" extra={<span className="dim">One per run. Adding a tool makes a new revision.</span>} pad={false}>
            <div className="tbl-fit"><Table rows={envs ?? []} empty="No run has created an environment yet. One appears here when you start a work package." cols={[
              { k: "workPackageId", h: "Work package", r: (e) => <><b>{e.workPackageId}</b><div className="sub mono" title={`digest ${e.digest}`}>{e.environmentId}</div></> },
              { k: "state", h: "State", r: (e) => <Badge>{e.state}</Badge> }, { k: "revision", h: "Revision", r: (e) => <span title={e.revisions?.map((r: any) => `r${r.revision}: ${r.reason}`).join("\n")}>r{e.revision}</span> },
              { k: "runtime", h: "Runs on", r: (e) => <>{e.runtime}<div className="sub">{e.runner}</div></> },
              { k: "x", h: "", r: (e) => <div className="row gap wrap">
                {["Running", "Active"].includes(e.state) && <><input aria-label="Capability to add" style={{ width: 140 }} value={expandCap} onChange={(x) => setExpandCap(x.target.value)} /><Btn small busy={busy === "Expand"} onClick={() => run("Expand", () => api(`/environments/${e.environmentId}/expand`, { capability: expandCap, reason: "requested from Environment Center" }), reloadEnvs)}>Add tool</Btn></>}
                {e.executionId && <Btn small kind="ghost" onClick={() => go(`cockpit?ex=${e.executionId}`)}>Cockpit →</Btn>}</div> }]} /></div>
          </Card>
        </div>
      </div>
    </Page>
  );
}
