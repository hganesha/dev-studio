import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { ago, Badge, Btn, Card, Disclosure, Empty, ErrorBox, Field, Loading, Page, plural } from "../ui";
import { environmentEligibility, runnerEligibility, smallestWorkload, type EligibilityVerdict, type RunnerDetail } from "../runnerReadiness";
import { EligibilityBadge } from "../Eligibility";

type Level = "low" | "medium" | "high";
type Choice = { model?: string; effort?: string };
type TierTable = Record<string, Partial<Record<Level, Choice>>>;
interface SecretState { name: string; label: string; set: boolean; updatedAt?: string; updatedBy?: string }
interface Env { id: string; name: string; runtime: string; pool?: string; modelTiers: TierTable; secrets: SecretState[] }
interface Runner { runnerId: string; poolId: string; runtimes: string[]; status: string; local: boolean; lastHeartbeat?: string; modelTiers: TierTable; secrets: SecretState[] }
interface View { environments: Env[]; runners: Runner[]; runtimes: string[]; secretNames: { name: string; label: string; use: string }[];
  tierSupport: Record<string, { model: boolean; efforts: string[] }> }

const LEVELS: Level[] = ["low", "medium", "high"];
const HARNESSES = ["claude", "codex", "pi"];
const NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", pi: "Pi" };
const RUNTIME_WORDS: Record<string, string> = { native: "this machine's processes", docker: "Docker on this machine", remote: "runner daemons" };

/**
 * Settings → Environments: the named places work runs (a runtime, optionally one runner pool), the connected runners, and
 * for each the secrets and model-tier defaults it carries. A secret's value can be set, replaced or removed here but is never
 * shown: the server returns only whether it is set and when it last changed.
 */
export function Environments() {
  const [view, error, load] = useApi<View>("/settings/environments");
  // wave2-B5: the scheduler's inventory (capacity, leases, job channel, declared members) decides each place's eligibility word
  const [inventory] = useApi<{ runners: RunnerDetail[]; profiles?: Record<string, { cpu: number; memoryGB: number }> }>("/runners", { poll: 8000 });
  if (error) return <ErrorBox error={error} />;
  if (!view) return <Loading />;
  return (
    <Page title="Environments" subtitle="Where steps run, the credentials each place uses and the model tiers it prefers. A secret is never shown again once saved.">
      <div className="stack">
        <Card title="How a step picks its credential and model">
          <p style={{ margin: 0 }}><b>Registry token:</b> the secret of the environment the step ran in, else the secret of its runner, else the server's
            environment variable the plan names (<span className="mono">DEVSTUDIO_NPM_TOKEN</span> by default).</p>
          <p style={{ margin: "8px 0 0" }}><b>Model and effort:</b> a value pinned on the step, else the runner's defaults, else the environment's defaults,
            else the table under Model tiers. The step's tier (low, medium, high) always comes from the plan.</p>
        </Card>
        <EnvironmentList view={view} reload={load} inventory={inventory} />
        <RunnerList view={view} reload={load} inventory={inventory} />
      </div>
    </Page>
  );
}

type Inventory = { runners: RunnerDetail[]; profiles?: Record<string, { cpu: number; memoryGB: number }> } | null | undefined;
const LOCAL = (view: View) => new Set(view.runners.filter(r => r.local).map(r => r.runnerId));

function EnvironmentList({ view, reload, inventory }: { view: View; reload: () => void; inventory: Inventory }) {
  const [draft, setDraft] = useState({ id: "", name: "", runtime: "remote", pool: "" });
  const { busy, run } = useAction();
  const add = () => run("Add environment", () => api(`/settings/environments/${encodeURIComponent(draft.id.trim())}`,
    { name: draft.name.trim(), runtime: draft.runtime, pool: draft.pool.trim() || undefined }, "PUT"), () => { setDraft({ id: "", name: "", runtime: "remote", pool: "" }); reload(); });
  return (
    <Card title="Environments" extra={<span className="dim">{plural(view.environments.length, "environment")}</span>}>
      {!view.environments.length && <Empty>No environments yet. Without one, steps use the runner's settings and the server's own credentials.</Empty>}
      <div className="stack">{view.environments.map(env => <Owner key={env.id} kind="environments" id={env.id} view={view} reload={reload}
        title={<><b>{env.name}</b> <span className="dim mono">{env.id}</span></>}
        verdict={inventory ? environmentEligibility(env, inventory.runners.map(r => ({ ...r, local: LOCAL(view).has(r.runnerId) })), smallestWorkload(inventory.profiles)) : undefined}
        detail={`Steps on ${RUNTIME_WORDS[env.runtime] ?? env.runtime}${env.pool ? ` in the runner pool ${env.pool}` : ""}`}
        secrets={env.secrets} tiers={env.modelTiers}
        saveTiers={table => api(`/settings/environments/${env.id}`, { name: env.name, runtime: env.runtime, pool: env.pool, modelTiers: table }, "PUT")}
        remove={{ label: "Remove environment", confirm: `Remove ${env.name}? Its secrets are deleted with it.`, call: () => api(`/settings/environments/${env.id}`, undefined, "DELETE") }} />)}</div>
      <Disclosure summary="Add an environment">
        <div className="grid g2" style={{ gap: "0 12px" }}>
          <Field label="Name"><input value={draft.name} placeholder="Staging runners" onChange={e => setDraft({ ...draft, name: e.target.value, id: draft.id || "" })} /></Field>
          <Field label="Short id" hint="Lowercase letters, digits and dashes"><input value={draft.id} placeholder="staging" onChange={e => setDraft({ ...draft, id: e.target.value })} /></Field>
          <Field label="Runtime"><select value={draft.runtime} onChange={e => setDraft({ ...draft, runtime: e.target.value })}>
            {view.runtimes.map(r => <option key={r} value={r}>{r} ({RUNTIME_WORDS[r] ?? r})</option>)}</select></Field>
          <Field label="Runner pool (optional)" hint="Only steps on runners in this pool"><input value={draft.pool} placeholder="any pool" onChange={e => setDraft({ ...draft, pool: e.target.value })} /></Field>
        </div>
        <Btn kind="primary" disabled={!draft.id.trim() || !draft.name.trim()} busy={busy === "Add environment"} onClick={add}>Add environment</Btn>
      </Disclosure>
    </Card>
  );
}

function RunnerList({ view, reload, inventory }: { view: View; reload: () => void; inventory: Inventory }) {
  return (
    <Card title="Runners" extra={<span className="dim">{plural(view.runners.length, "connected runner")}</span>}>
      {!view.runners.length && <Empty>No runners are connected.</Empty>}
      <div className="stack">{view.runners.map(r => <Owner key={r.runnerId} kind="runners" id={r.runnerId} view={view} reload={reload}
        title={<b className="mono">{r.runnerId}</b>}
        verdict={(() => { const live = inventory?.runners.find(x => x.runnerId === r.runnerId); return live && runnerEligibility(live, smallestWorkload(inventory?.profiles)); })()}
        detail={`${r.local ? "This machine" : `Pool ${r.poolId}`} · runs ${r.runtimes.join(", ")}${r.lastHeartbeat ? ` · seen ${ago(r.lastHeartbeat)}` : ""}`}
        secrets={r.secrets} tiers={r.modelTiers}
        saveTiers={table => api(`/settings/runners/${encodeURIComponent(r.runnerId)}/model-tiers`, { table }, "PUT")}
        remove={r.local ? undefined : { label: "Remove runner", confirm: `Remove ${r.runnerId}? Its secrets, credential selections and model-tier defaults are deleted; the daemon registers afresh if it reconnects.`,
          call: () => api(`/runners/${encodeURIComponent(r.runnerId)}`, undefined, "DELETE") }} />)}</div>
    </Card>
  );
}

function Owner({ kind, id, title, verdict, detail, secrets, tiers, view, reload, saveTiers, remove }: {
  kind: "environments" | "runners"; id: string; title: React.ReactNode; verdict?: EligibilityVerdict; detail: string; secrets: SecretState[]; tiers: TierTable; view: View; reload: () => void;
  saveTiers: (table: TierTable) => Promise<unknown>; remove?: { label: string; confirm: string; call: () => Promise<unknown> };
}) {
  const { busy, run } = useAction();
  const setCount = secrets.filter(s => s.set).length;
  const tierCount = Object.values(tiers).reduce((n, row) => n + Object.keys(row ?? {}).length, 0);
  return (
    <div className="owner-block" style={{ borderTop: "1px solid var(--line, #e5e5e5)", paddingTop: 12 }}>
      <div className="row gap wrap" style={{ justifyContent: "space-between" }}>
        <div>{title}{verdict && <> <EligibilityBadge verdict={verdict} /></>}<div className="dim">{detail}</div>
          {verdict && <div className="dim">{verdict.reason}</div>}</div>
        <span className="dim">{plural(setCount, "secret")} set · {tierCount ? plural(tierCount, "tier default") : "no tier defaults"}</span>
      </div>
      <div className="stack" style={{ gap: 6, marginTop: 10 }}>
        {secrets.map(s => <SecretRow key={s.name} kind={kind} owner={id} secret={s} use={view.secretNames.find(n => n.name === s.name)?.use} reload={reload} />)}
      </div>
      <Disclosure summary="Model-tier defaults">
        <TierDefaults table={tiers} support={view.tierSupport} save={saveTiers} reload={reload} />
      </Disclosure>
      {remove && <div style={{ marginTop: 8 }}><Btn small kind="danger" busy={busy === remove.label}
        onClick={() => { if (confirm(remove.confirm)) run(remove.label, remove.call, reload); }}>{remove.label}</Btn></div>}
    </div>
  );
}

/** One secret: set or not, when it changed, and set / replace / remove. The value typed is sent once and then cleared. */
function SecretRow({ kind, owner, secret, use, reload }: { kind: string; owner: string; secret: SecretState; use?: string; reload: () => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const { busy, run } = useAction();
  const path = `/settings/${kind}/${encodeURIComponent(owner)}/secrets/${secret.name}`;
  useEffect(() => { if (!editing) setValue(""); }, [editing]);
  const save = () => run(`Save the ${secret.label.toLowerCase()}`, () => api(path, { value }, "PUT"), () => { setValue(""); setEditing(false); reload(); });
  return (
    <div className="secret-row">
      <div className="row gap wrap" style={{ justifyContent: "space-between" }}>
        <span title={use}><b>{secret.label}</b>{" "}
          {secret.set ? <><Badge tone="done">Set</Badge> <span className="dim">changed {ago(secret.updatedAt)}{secret.updatedBy ? ` by ${secret.updatedBy}` : ""}</span></>
            : <Badge tone="muted">Not set</Badge>}</span>
        {!editing && <span className="row gap">
          <Btn small onClick={() => setEditing(true)}>{secret.set ? "Replace" : "Set"}</Btn>
          {secret.set && <Btn small kind="ghost" busy={busy === `Remove the ${secret.label.toLowerCase()}`}
            onClick={() => { if (confirm(`Remove the ${secret.label.toLowerCase()} for ${owner}?`)) run(`Remove the ${secret.label.toLowerCase()}`, () => api(path, undefined, "DELETE"), reload); }}>Remove</Btn>}
        </span>}
      </div>
      {editing && <div className="row gap" style={{ marginTop: 6 }}>
        <input type="password" autoComplete="new-password" spellCheck={false} aria-label={`${secret.label} for ${owner}`} placeholder="Paste the token"
          value={value} onChange={e => setValue(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && value) save(); }} />
        <Btn kind="primary" disabled={!value} busy={busy === `Save the ${secret.label.toLowerCase()}`} onClick={save}>Save</Btn>
        <Btn kind="ghost" onClick={() => setEditing(false)}>Cancel</Btn>
      </div>}
    </div>
  );
}

/** Model and effort per harness and tier for one runner or environment. An empty cell means "not set here". */
function TierDefaults({ table, support, save, reload }: { table: TierTable; support: View["tierSupport"]; save: (t: TierTable) => Promise<unknown>; reload: () => void }) {
  const [draft, setDraft] = useState<TierTable>(structuredClone(table));
  const { busy, run } = useAction();
  useEffect(() => setDraft(structuredClone(table)), [JSON.stringify(table)]);
  const set = (h: string, level: Level, field: keyof Choice, value: string) =>
    setDraft({ ...draft, [h]: { ...draft[h], [level]: { ...draft[h]?.[level], [field]: value || undefined } } });
  const clean = (t: TierTable) => Object.fromEntries(Object.entries(t).map(([h, row]) => [h, Object.fromEntries(Object.entries(row ?? {})
    .filter(([, c]) => c?.model || c?.effort))]).filter(([, row]) => Object.keys(row).length));
  const changed = JSON.stringify(clean(draft)) !== JSON.stringify(clean(table));
  return <>
    <div className="tbl-wrap"><table className="tbl tier-table">
      <thead><tr><th>Agent</th>{LEVELS.map(l => <th key={l}>{l[0].toUpperCase() + l.slice(1)}</th>)}</tr></thead>
      <tbody>{HARNESSES.map(h => <tr key={h}><td><b>{NAMES[h]}</b></td>{LEVELS.map(level => <td key={level}><div className="col" style={{ gap: 4 }}>
        {support[h]?.model && <input aria-label={`${NAMES[h]} ${level} model default`} placeholder="not set" value={draft[h]?.[level]?.model ?? ""}
          onChange={e => set(h, level, "model", e.target.value.trim())} />}
        <select aria-label={`${NAMES[h]} ${level} effort default`} value={draft[h]?.[level]?.effort ?? ""} onChange={e => set(h, level, "effort", e.target.value)}>
          <option value="">effort not set</option>{support[h]?.efforts.map(effort => <option key={effort}>{effort}</option>)}</select>
      </div></td>)}</tr>)}</tbody>
    </table></div>
    <div className="row gap" style={{ marginTop: 8 }}>
      <Btn small kind="primary" disabled={!changed} busy={busy === "Save tier defaults"} onClick={() => run("Save tier defaults", () => save(clean(draft)), reload)}>Save defaults</Btn>
      <Btn small kind="ghost" disabled={!changed} onClick={() => setDraft(structuredClone(table))}>Undo changes</Btn>
    </div>
  </>;
}
