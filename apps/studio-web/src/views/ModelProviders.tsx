import React, { useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { ago, Badge, Btn, Card, Disclosure, Empty, Field, KV, plural } from "../ui";
import type { CredentialRunner } from "../../../../packages/contracts/runner-credentials";
import type { ModelConnection } from "../../../../packages/contracts/index.ts";

/** What GET /api/model-connections returns (wave2-B2). Never a key: only whether one is set, and when. */
export interface ModelConnectionsView {
  connections: (ModelConnection & { key: { set: boolean; updatedAt?: string; updatedBy?: string }; usedBy: { id: string; name: string }[] })[];
  providers: Record<string, { label: string; baseUrl: string; harnesses: string[] }>;
}

/**
 * Settings → Connections → Model providers (wave2-B2): provider accounts that execution profiles bind runs to. Saving and
 * testing access are separate actions; a test makes one small read-only call to list the models the key can use.
 */
export function ModelProviders() {
  const [view, error, reload] = useApi<ModelConnectionsView>("/model-connections");
  return <ProviderKeys view={view} error={error} reload={reload} />;
}

export function ProviderKeys({ view, error, reload, runners = [] }: { runners?: CredentialRunner[]; view: ModelConnectionsView | null; error: string | null; reload: () => void }) {
  const active = view?.connections.filter(c => c.state === "active") ?? [];
  const revoked = view?.connections.filter(c => c.state === "revoked") ?? [];
  return (
    <section className="stack" aria-label="Model providers">
      <h2 className="section-h">Model providers</h2>
      <p className="muted" style={{ marginTop: 0 }}>Studio encrypts API keys on this controller and never displays them again. Test access asks the provider for its model list.
        Choose a key in <a href="#/settings/credentials">Credentials</a> for a local agent or in <a href="#/settings/agents">Agents</a> for an execution profile.</p>
      {error && <div className="errbox">{error}</div>}
      {!view ? <Empty>Loading…</Empty> : <>
        {active.map(c => <ModelConnectionCard key={c.id} connection={c} providers={view.providers} reload={reload}
          assignments={runners.flatMap(r => Object.entries(r.sources).filter(([, source]) => source === "connection:" + c.id)
            .map(([agent]) => agent + " on " + r.id))} />)}
        <AddModelConnection providers={view.providers} reload={reload} first={!active.length} />
        {revoked.length > 0 && <Disclosure summary={`Revoked connections (${revoked.length})`}>
          {revoked.map(c => <p key={c.id} className="dim">{c.name} ({view.providers[c.provider]?.label ?? c.provider}), revoked {ago(c.revokedAt)}{c.revokedBy ? ` by ${c.revokedBy}` : ""}</p>)}
        </Disclosure>}
      </>}
    </section>
  );
}

function ModelConnectionCard({ connection: c, providers, reload, assignments }: { assignments: string[]; connection: ModelConnectionsView["connections"][number]; providers: ModelConnectionsView["providers"]; reload: () => void }) {
  const { busy, run } = useAction();
  const [key, setKey] = useState("");
  const probe = () => run("Test access", async () => {
    const result = await api<ModelConnection>(`/model-connections/${c.id}/probe`, {});
    reload();
    if (!result.probe?.ok) throw new Error(result.probe?.detail ?? "Could not verify this key.");
  });
  const replace = () => run("Replace key", () => api(`/model-connections/${c.id}/key`, { revision: c.revision, key }, "PUT"), () => { setKey(""); reload(); });
  const revoke = () => {
    const using = c.usedBy.length ? ` ${plural(c.usedBy.length, "profile")} (${c.usedBy.map(p => p.name).join(", ")}) will stop before the first turn of any run until it is bound to another connection.` : "";
    const affected = assignments.length ? ` Choose a different credential for ${assignments.join(", ")} before running again.` : "";
    if (confirm(`Revoke ${c.name}? Studio deletes its key.${using}${affected}`)) run("Revoke", () => api(`/model-connections/${c.id}/revoke`, { revision: c.revision }), reload);
  };
  const result = c.probe;
  return (
    <Card title={<>{c.name} <span className="dim" style={{ fontWeight: 400 }}>{providers[c.provider]?.label ?? c.provider}</span></>}
      extra={<div className="row gap"><Btn small busy={busy === "Test access"} onClick={probe}>Test access</Btn><Btn small kind="danger" busy={busy === "Revoke"} onClick={revoke}>Revoke</Btn></div>}>
      <KV items={[
        ["Address", <span className="mono">{c.baseUrl ?? providers[c.provider]?.baseUrl}</span>],
        ["Model egress", c.hosts.join(", ")],
        ["Key", c.key.set ? <span><Badge tone="done">Set</Badge> <span className="dim">changed {ago(c.key.updatedAt)}{c.key.updatedBy ? ` by ${c.key.updatedBy}` : ""}</span></span> : <Badge tone="attention">Not set</Badge>],
        ["Last test", !result ? <span className="dim">Not tested yet</span> : <span>{result.ok ? <Badge tone="done">Works</Badge> : <Badge tone="attention">Failed</Badge>} {result.detail} <span className="dim">{ago(result.at)}</span></span>],
        ["Used by", [...c.usedBy.map(p => p.name), ...assignments].join(", ") || <span className="dim">No execution profile yet</span>],
      ]} />
      {result?.ok && result.models.length > 0 && <Disclosure summary={`Models (${result.models.length})`}><p className="mono">{result.models.join(", ")}</p></Disclosure>}
      <Disclosure summary="Replace the key">
        <div className="row gap wrap" style={{ alignItems: "flex-end" }}>
          <Field label="New key" hint="Testing access again checks the new key."><input type="password" aria-label={`New key for ${c.name}`} value={key} onChange={e => setKey(e.target.value)} autoComplete="off" /></Field>
          <Btn small kind="primary" disabled={!key.trim()} busy={busy === "Replace key"} onClick={replace}>Replace</Btn>
        </div>
      </Disclosure>
    </Card>
  );
}

function AddModelConnection({ providers, reload, first }: { providers: ModelConnectionsView["providers"]; reload: () => void; first: boolean }) {
  const [draft, setDraft] = useState({ name: "", provider: "anthropic", baseUrl: "", key: "" });
  const { busy, run } = useAction();
  const set = (k: keyof typeof draft) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setDraft({ ...draft, [k]: e.target.value });
  const save = () => run("Add model connection", () => api("/model-connections", { name: draft.name.trim(), provider: draft.provider, key: draft.key, ...(draft.baseUrl.trim() && { baseUrl: draft.baseUrl.trim() }) }),
    () => { setDraft({ name: "", provider: draft.provider, baseUrl: "", key: "" }); reload(); });
  const form = <div className="stack">
    <div className="grid g2" style={{ gap: "0 12px" }}>
      <Field label="Name"><input aria-label="Connection name" value={draft.name} placeholder="Team Anthropic" onChange={set("name")} /></Field>
      <Field label="Provider"><select aria-label="Provider" value={draft.provider} onChange={set("provider")}>
        {Object.entries(providers).map(([id, p]) => <option key={id} value={id}>{p.label}</option>)}</select></Field>
      <Field label="Base URL (optional)" hint={`Leave empty for ${providers[draft.provider]?.baseUrl ?? "the provider's API"}`}>
        <input aria-label="Base URL" value={draft.baseUrl} placeholder="https://gateway.example.com/anthropic" onChange={set("baseUrl")} /></Field>
      <Field label="API key" hint="Stored encrypted on this server"><input type="password" aria-label="Provider key" value={draft.key} onChange={set("key")} autoComplete="off" /></Field>
    </div>
    <div><Btn kind="primary" disabled={!draft.name.trim() || !draft.key.trim()} busy={busy === "Add model connection"} onClick={save}>Save connection</Btn></div>
  </div>;
  return first ? <Card title="Add a model connection">{form}</Card> : <Disclosure summary="Add a model connection">{form}</Disclosure>;
}
