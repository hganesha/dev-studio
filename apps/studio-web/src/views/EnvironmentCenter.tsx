import React, { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { Badge, Btn, Card, Copy, Empty, Field, KV, Page, Segmented, short, Table, Tabs } from "../ui";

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
  useEffect(() => { if (repoId) void api("/environments/compile", body).then(setResult).catch(() => setResult(null)); }, [body, repoId]);

  const nodes = result?.graph?.nodes ?? [];
  const pp = result?.physicalPlan, lp = result?.logicalPlan;
  const spec = result ? JSON.stringify({ environmentPlan: lp, lock: result.lock, runtime: pp && { runtime: pp.runtime, runner: pp.runnerId, pool: pp.poolId, imageKey: pp.imageKey, dependencyCacheKey: pp.dependencyCacheKey, reuse: pp.reuseStrategy, resources: pp.resources }, policy: result.policy && { allowed: result.policy.allowed, decisions: result.policy.decisions } }, null, 2) : "";
  const repo = repos?.find((r) => r.id === repoId);

  return (
    <Page title="Environment Center" subtitle="Compile, inspect and copy an agent execution environment — without provisioning anything (§42)."
      actions={<><Btn busy={busy === "Compile environment"} onClick={compile} disabled={!repoId}>Recompile</Btn>{spec && <Copy text={spec} label="Copy proposed environment specification" />}</>}>
      <div className="grid g-side-l">
        <div className="stack">
          <Card title="Inputs">
            <Field label="Repository"><select value={repoId} onChange={(e) => setRepoId(e.target.value)}>{(repos ?? []).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select></Field>
            {repo?.profile && <p className="dim" style={{ margin: "-6px 0 12px", fontSize: 12 }}>{repo.profile.summary}</p>}
            <Field label="Environment profile">
              <div className="picker" style={{ gridTemplateColumns: "1fr" }}>
                {q.wp && <button className={`pick ${preset === "wp" ? "on" : ""}`} onClick={() => setPreset("wp")}><b>{q.wp} (from plan)</b><small>Exact work-package requirements</small></button>}
                {PRESETS.map((x) => <button key={x.id} className={`pick ${preset === x.id ? "on" : ""}`} onClick={() => setPreset(x.id)}><b>{x.label}</b><small>{x.hint}</small></button>)}
              </div>
            </Field>
            <Field label="Coding harness">
              <div className="picker">{HARNESSES.map((h) => <button key={h.id} className={`pick ${harness === h.id ? "on" : ""}`} onClick={() => setHarness(h.id)}><b>{h.label}</b><small>{h.hint}</small></button>)}</div>
            </Field>
            <Field label="Isolation"><Segmented value={isolation} onChange={setIsolation} options={[{ id: "standard", label: "Standard", hint: "Shared VMSS + container isolation" }, { id: "dedicated", label: "Dedicated", hint: "Dedicated VM per execution" }]} /></Field>
            <Field label="Network profile"><select value={network} onChange={(e) => setNetwork(e.target.value)}>{["restricted", "approved-registry", "approved-model-endpoints", "open"].map((n) => <option key={n}>{n}</option>)}</select></Field>
            {preset !== "wp" && <Field label="Additional capabilities" hint="Comma separated, e.g. runtime.python, broker.kafka"><input value={extraCaps} onChange={(e) => setExtraCaps(e.target.value)} placeholder="capability ids" /></Field>}
          </Card>
        </div>

        <div className="stack">
          {!result ? <Card><Empty>{repoId ? "Compiling…" : "Select a repository."}</Empty></Card> : <>
            <div className="hero">
              <div className="row between wrap gap">
                <div>
                  <div className="dim" style={{ fontSize: 11.5, textTransform: "uppercase", letterSpacing: ".08em" }}>Proposed runtime</div>
                  <div style={{ fontSize: 19, fontWeight: 650, marginTop: 2 }}>{pp ? `${pp.runtime === "vmss-docker" ? "Linux VMSS + Docker" : pp.runtime === "dedicated-vm" ? "Dedicated VM" : pp.runtime === "native" ? "Native (local runner)" : pp.runtime} · ${pp.resources.cpu} vCPU / ${pp.resources.memoryGB} GB` : "No eligible runtime"}</div>
                  <div className="muted" style={{ marginTop: 2 }}>{pp ? <>{pp.runnerId} · {pp.poolId} · {pp.resources.diskGB} GB disk · {lp?.resources?.profile} · ~{pp.estimatedProvisioningSeconds}s to provision</> : result.blockedReasons?.join(" · ")}</div>
                </div>
                <div className="col" style={{ alignItems: "flex-end", gap: 6, marginLeft: "auto" }}>
                  <Badge tone={result.status === "compiled" ? "ok" : "bad"}>{result.status}</Badge>
                  <span className="mono dim" title={result.lock?.environmentDigest}>env {short(result.lock?.environmentDigest)}</span>
                  {pp && <span className="mono dim" title={pp.imageKey}>image {short(pp.imageKey)} · {pp.cacheStatus} · {pp.reuseStrategy}</span>}
                </div>
              </div>
              {result.blockedReasons?.length > 0 && <div className="errbox" style={{ marginTop: 12, marginBottom: 0 }}>{result.blockedReasons.map((r: string) => <div key={r}>• {r}</div>)}</div>}
              {result.graph.pendingApprovals?.length > 0 && <div className="warnbox" style={{ marginTop: 12 }}>
                <b>Approval required</b> — inferred or unapproved requirements are never installed automatically:
                {result.graph.pendingApprovals.map((a: any) => <label key={a.capability} className="chk"><input type="checkbox" checked={approvals.includes(a.capability)} onChange={(e) => setApprovals(e.target.checked ? [...approvals, a.capability] : approvals.filter((x) => x !== a.capability))} /><span className="mono">{a.capability}</span> <span className="dim">{a.reason ?? a.classification}</span></label>)}
              </div>}
            </div>

            <Card pad={false}>
              <div style={{ padding: "4px 14px 0" }}><Tabs value={tab} onChange={setTab} tabs={[{ id: "components", label: `Components (${nodes.length})` }, { id: "requirements", label: `Requirements (${result.requirements.length})` }, { id: "runtime", label: "Runtime selection" }, { id: "artifacts", label: "Artifacts" }, { id: "lock", label: "Lock & policy" }, { id: "spec", label: "Specification" }]} /></div>
              {tab === "components" && <div className="card-body">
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
              {tab === "requirements" && <Table rows={result.requirements} cols={[
                { k: "capability", h: "Capability", r: (r) => <span className="mono">{r.capability}</span> }, { k: "v", h: "Constraint", r: (r) => <span className="mono">{r.versionConstraint ?? r.constraint ?? "*"}</span> },
                { k: "src", h: "Source", r: (r) => <Badge tone="info">{r.source.kind}</Badge> }, { k: "classification", h: "Class", r: (r) => <Badge>{r.classification}</Badge> },
                { k: "p", h: "Provenance", r: (r) => <span className="mono dim">{r.source.path ?? r.source.ref}</span> }]} />}
              {tab === "runtime" && pp && <Table rows={pp.candidates} cols={[
                { k: "runnerId", h: "Runner", r: (c) => <><b>{c.runnerId}</b>{c.runnerId === pp.runnerId && <> <Badge tone="ok">selected</Badge></>}</> }, { k: "runtime", h: "Runtime" },
                { k: "eligible", h: "Eligible", r: (c) => c.eligible ? <span className="check-ok">✓ eligible</span> : <span className="check-bad">✗</span> },
                { k: "score", h: "Score", r: (c) => c.eligible ? (c.score ?? 0).toFixed(1) : "" },
                { k: "why", h: "Rejections / breakdown", r: (c) => c.eligible ? <span className="dim mono">{Object.entries(c.breakdown ?? {}).map(([k, v]) => `${k} ${Number(v).toFixed(0)}`).join(" · ")}</span> : <span className="dim">{c.rejections.join("; ")}</span> }]} />}
              {tab === "runtime" && !pp && <Empty>No physical plan — resolve the blocking reasons first.</Empty>}
              {tab === "artifacts" && pp && <div className="card-body">
                <div className="row gap wrap" style={{ marginBottom: 10 }}>{pp.artifacts.map((a: any, i: number) => <Btn small key={a.name} kind={artifact === i ? "primary" : "default"} onClick={() => setArtifact(i)}>{a.name}</Btn>)}<span className="grow" />{pp.artifacts[artifact] && <Copy text={pp.artifacts[artifact].content} />}</div>
                <pre className="code" style={{ maxHeight: 520 }}>{pp.artifacts[artifact]?.content}</pre>
                <p className="dim" style={{ marginTop: 8, fontSize: 12 }}>Images never contain source code, prompts or credentials — those are hydrated at runtime through brokered, short-lived bindings.</p>
              </div>}
              {tab === "lock" && <div className="card-body grid g2">
                <div><h4 style={{ marginTop: 0 }}>Environment lock</h4>{result.lock ? <KV items={[["Digest", <span className="mono">{result.lock.environmentDigest}</span>], ["Compiler", result.lock.compilerVersion], ["Registry", result.lock.registryRevision], ["Base image", <span className="mono">{short(result.lock.baseImageDigest, 20)}</span>], ["Policy", result.lock.policyDecisionRef], ["Components", result.lock.components.length]]} /> : <Empty>No lock (blocked)</Empty>}</div>
                <div><h4 style={{ marginTop: 0 }}>Policy decisions</h4>{result.policy?.decisions.map((d: any, i: number) => <div key={i} style={{ marginBottom: 6 }}><Badge>{d.effect}</Badge> <span className="mono">{d.rule}</span> <span className="dim">{d.subject} — {d.reason}</span></div>)}</div>
              </div>}
              {tab === "spec" && <div className="card-body"><div className="row between" style={{ marginBottom: 8 }}><span className="dim">EnvironmentPlan + lock + runtime binding</span><Copy text={spec} /></div><pre className="code" style={{ maxHeight: 560 }}>{spec}</pre></div>}
            </Card>
          </>}

          <Card title="Live environments" extra={<span className="dim">Provisioned per execution attempt · expansion creates a new revision (§16)</span>} pad={false}>
            <Table rows={envs ?? []} empty="No environments provisioned yet — dispatch a work package." cols={[
              { k: "environmentId", h: "Environment", r: (e) => <span className="mono">{e.environmentId}</span> }, { k: "workPackageId", h: "WP" },
              { k: "state", h: "State", r: (e) => <Badge>{e.state}</Badge> }, { k: "revision", h: "Rev", r: (e) => <span title={e.revisions?.map((r: any) => `r${r.revision}: ${r.reason}`).join("\n")}>r{e.revision}</span> },
              { k: "runtime", h: "Runtime", r: (e) => <>{e.runtime} <span className="dim">{e.runner}</span></> }, { k: "digest", h: "Digest", r: (e) => <span className="mono dim">{short(e.digest)}</span> },
              { k: "x", h: "", r: (e) => <div className="row gap">
                {["Running", "Active"].includes(e.state) && <><input style={{ width: 140 }} value={expandCap} onChange={(x) => setExpandCap(x.target.value)} /><Btn small busy={busy === "Expand"} onClick={() => run("Expand", () => api(`/environments/${e.environmentId}/expand`, { capability: expandCap, reason: "requested from Environment Center" }), reloadEnvs)}>Expand</Btn></>}
                {e.executionId && <Btn small kind="ghost" onClick={() => go(`cockpit?ex=${e.executionId}`)}>Cockpit →</Btn>}</div> }]} />
          </Card>
        </div>
      </div>
    </Page>
  );
}
