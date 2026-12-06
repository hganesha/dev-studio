import React, { useEffect, useState } from "react";
import { api, ApiError } from "../api";
import { useAction, useApi } from "../hooks";
import { ago, Badge, Btn, Card, ErrorBox, Loading } from "../ui";
import type { EffectiveSetting, HarnessId, HarnessIntegrationSettings, ScopedSettingsRecord, SettingScope } from "../../../../packages/contracts/index.ts";

/**
 * wave2-B3: Settings → Agents → "How each agent connects". Each harness's integration and protocol is the scoped setting
 * `harnessIntegrations`, set for this installation, a workspace or a project, over the shipped YAML defaults. Each choice
 * shows what it resolves to on the live runners before anyone runs a task.
 */
type Entry = { integration?: string; protocol?: "cli" | "acp" | "auto" };
interface Inventory {
  acpVerified: HarnessId[];
  harnesses: { id: HarnessId; seed: Entry | null; integrations: { id: string; label: string }[] }[];
  runners: { runnerId: string; status: string; probes: Record<string, { ok: boolean; at: string; detail?: string; version?: string }> }[];
}
interface Preflight { ready: boolean; results: { runnerId: string; available: boolean; probed?: boolean; integration?: string; reason: string; probedAt?: string }[] }
type Effective = { settings: { harnessIntegrations: EffectiveSetting<HarnessIntegrationSettings> & { sources?: Partial<Record<HarnessId, { source: SettingScope; sourceId?: string }>> } } };
interface ScopeRecord extends ScopedSettingsRecord { scope: string; id: string }

const NAMES: Record<HarnessId, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", pi: "Pi", fixture: "Test fixture" };
const SCOPE_WORDS: Record<SettingScope, string> = {
  task: "the task", repository: "a repository", project: "the project", workspace: "the workspace", installation: "this installation", seed: "Studio's default",
};
const PROTOCOL_WORDS = { auto: "Automatic", cli: "CLI", acp: "ACP" } as const;
const INHERIT = "__inherit";
const describe = (entry?: Entry) => entry ? `${entry.integration && entry.integration !== "auto" ? entry.integration : "Automatic"} · ${PROTOCOL_WORDS[entry.protocol ?? "cli"]}` : "Automatic · CLI";

/** What one choice does on each live runner: the integration it resolves to, or why it cannot run. */
function PreflightLine({ harness, entry }: { harness: HarnessId; entry: Entry }) {
  const query = new URLSearchParams({ harness, ...(entry.integration && { integration: entry.integration }), ...(entry.protocol && { protocol: entry.protocol }) });
  const [result, error] = useApi<Preflight>(`/harness-integrations/preflight?${query}`);
  if (error) return <span className="dim" role="status">{error}</span>;
  if (!result) return <span className="dim">Checking…</span>;
  if (!result.results.length) return <span className="dim">No live runner to check against.</span>;
  return <div className="stack" style={{ gap: 2 }} role="status" aria-label={`Preflight for ${NAMES[harness]}`}>
    {result.results.map(r => <span key={r.runnerId}>
      {r.probed === false ? <Badge tone="neutral">Not checked</Badge> : <Badge tone={r.available ? "done" : "attention"}>{r.available ? "Ready" : "Will not run"}</Badge>}
      {" "}<span className="dim">{r.runnerId}: {r.reason}</span>
    </span>)}
  </div>;
}

export function HarnessIntegrations() {
  const [inventory, invError] = useApi<Inventory>("/harness-integrations");
  const [projects] = useApi<{ id: string; name: string; studioWorkspaceId: string }[]>("/projects");
  const [target, setTarget] = useState("installation:installation");
  const [scope, id] = target.split(":") as ["installation" | "workspace" | "project", string];
  const [record, error, reload] = useApi<ScopeRecord>(`/scopes/${scope}/${encodeURIComponent(id)}/settings`);
  const [effective, , reloadEffective] = useApi<Effective>(scope === "installation" ? null
    : `/effective-settings?${scope === "project" ? "projectId" : "studioWorkspaceId"}=${encodeURIComponent(id)}`);
  const [draft, setDraft] = useState<HarnessIntegrationSettings>({});
  const [problem, setProblem] = useState<string | null>(null);
  const { busy, run } = useAction();
  useEffect(() => { if (record) setDraft(structuredClone(record.defaults.harnessIntegrations ?? {})); }, [record]);
  if (invError) return <ErrorBox error={invError} />;
  if (!inventory || !record || (scope !== "installation" && !effective)) return <Loading />;

  const setting = effective?.settings.harnessIntegrations;
  const locked = setting?.lock && setting.lock.scope !== scope ? setting.lock : undefined;
  const saved = record.defaults.harnessIntegrations ?? {};
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const seedOf = (h: HarnessId) => inventory.harnesses.find(x => x.id === h)?.seed ?? undefined;
  /** What a harness inherits at this scope: the broader scopes' value, or the shipped default for the installation. */
  const inherited = (h: HarnessId): { entry?: Entry; from: SettingScope } => {
    if (!setting) return { entry: seedOf(h), from: "seed" };
    const fromHere = setting.sources?.[h]?.source === scope;
    if (!fromHere) return { entry: setting.value?.[h] ?? seedOf(h), from: setting.sources?.[h]?.source ?? "seed" };
    const below = setting.inherited?.value as HarnessIntegrationSettings | undefined;
    return { entry: below?.[h] ?? seedOf(h), from: below?.[h] ? setting.inherited!.source : "seed" };
  };
  const change = (h: HarnessId, next: Entry | undefined) => {
    const copy = structuredClone(draft);
    if (next) copy[h] = next as HarnessIntegrationSettings[HarnessId]; else delete copy[h];
    setDraft(copy);
  };
  const save = () => run("Save agent integrations", async () => {
    setProblem(null);
    const body = Object.keys(draft).length ? { set: { harnessIntegrations: draft } } : { clear: ["harnessIntegrations"] };
    try { return await api(`/scopes/${scope}/${encodeURIComponent(id)}/settings`, { revision: record.revision, ...body }, "PUT"); }
    catch (e) {
      if (e instanceof ApiError && (e.status === 409 || e.status === 423)) setProblem(e.status === 409 ? "Someone else saved these settings first. Reload to see their version." : e.message);
      throw e;
    }
  }, () => { void reload(); void reloadEffective(); });

  const workspaces = [...new Set((projects ?? []).map(p => p.studioWorkspaceId))];
  return <section className="page stack" aria-label="How each agent connects">
    <h2 className="section-h">How each agent connects</h2>
    <p className="muted">Each agent runs through an integration: a CLI, an app server or ACP. Choose one for this installation, a workspace or a project; a narrower choice wins. Each choice is checked against the live runners before any task runs.</p>
    <Card title="Choices" extra={<select aria-label="Set integrations for" value={target} onChange={e => { setTarget(e.target.value); setProblem(null); }} style={{ width: 240 }}>
      <option value="installation:installation">This installation</option>
      {workspaces.map(ws => <option key={ws} value={`workspace:${ws}`}>Workspace {ws}</option>)}
      {(projects ?? []).map(p => <option key={p.id} value={`project:${p.id}`}>Project {p.name}</option>)}
    </select>}>
      <div className="stack">
        {locked && <div className="warnbox" role="status"><Badge tone="attention">Policy locked</Badge> Set by {SCOPE_WORDS[locked.scope]}: {locked.reason}</div>}
        <ErrorBox error={error ?? problem} />
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>Agent</th><th>Integration</th><th>Protocol</th><th>Before a task runs</th></tr></thead>
          <tbody>{inventory.harnesses.map(({ id: h, integrations }) => {
            const own = draft[h] as Entry | undefined;
            const from = inherited(h);
            const verified = inventory.acpVerified.includes(h);
            const resolved: Entry = own ?? from.entry ?? { integration: "auto", protocol: "cli" };
            return <tr key={h}>
              <td><b>{NAMES[h]}</b><div>{verified ? <Badge tone="done">ACP verified</Badge> : <span className="dim">ACP not verified</span>}</div></td>
              <td><select aria-label={`${NAMES[h]} integration`} disabled={!!locked} value={own ? own.integration ?? "auto" : INHERIT}
                onChange={e => change(h, e.target.value === INHERIT ? undefined : { integration: e.target.value, protocol: own?.protocol ?? from.entry?.protocol ?? "cli" })}>
                <option value={INHERIT}>Inherited</option>
                <option value="auto">Automatic</option>
                {integrations.map(i => <option key={i.id} value={i.id}>{i.id}: {i.label}</option>)}
              </select>
              {!own && <div className="dim">{describe(from.entry)}, from {SCOPE_WORDS[from.from]}</div>}</td>
              <td><select aria-label={`${NAMES[h]} protocol`} disabled={!!locked || !own} value={own?.protocol ?? from.entry?.protocol ?? "cli"}
                onChange={e => change(h, { ...own, protocol: e.target.value as Entry["protocol"] })}>
                <option value="cli">CLI</option>
                <option value="auto">Automatic (ACP only when verified)</option>
                <option value="acp">{verified ? "ACP" : "ACP (not verified)"}</option>
              </select></td>
              <td><PreflightLine harness={h} entry={resolved} /></td>
            </tr>;
          })}</tbody>
        </table></div>
        <div className="row gap">
          <Btn kind="primary" disabled={!dirty || !!locked} busy={busy === "Save agent integrations"} onClick={save}>Save</Btn>
          <Btn kind="ghost" disabled={!dirty} onClick={() => setDraft(structuredClone(saved))}>Undo changes</Btn>
          {record.updatedBy && <span className="dim">Revision {record.revision} · changed by {record.updatedBy}</span>}
        </div>
      </div>
    </Card>
    <Card title="What each runner found" pad={false}>
      {!inventory.runners.length ? <p className="dim" style={{ padding: 16 }}>No live runner has reported its integrations yet.</p> :
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>Runner</th><th>Integration</th><th>Result</th><th>Probed</th></tr></thead>
          <tbody>{inventory.runners.flatMap(r => {
            const probes = Object.entries(r.probes);
            if (!probes.length) return [<tr key={r.runnerId}><td><b>{r.runnerId}</b></td><td colSpan={3} className="dim">Not probed yet</td></tr>];
            return probes.map(([integration, probe], i) => <tr key={`${r.runnerId}:${integration}`}>
              <td>{i === 0 ? <b>{r.runnerId}</b> : null}</td>
              <td className="mono">{integration}</td>
              <td>{probe.ok ? <Badge tone="done">Available</Badge> : <Badge tone="neutral">Unavailable</Badge>}
                {probe.version && <span className="dim"> {probe.version}</span>}{!probe.ok && probe.detail && <div className="dim">{probe.detail}</div>}</td>
              <td title={probe.at}>{ago(probe.at)}</td>
            </tr>);
          })}</tbody>
        </table></div>}
    </Card>
  </section>;
}
