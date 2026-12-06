import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { ago, Badge, Btn, Card, Disclosure, Empty, Field, KV, Page, plural, Table } from "../ui";
import type { GitHubAppConnection, GitHubInstallationRecord, RepositoryBinding } from "../../../../packages/contracts/index.ts";
import { ModelProviders } from "./ModelProviders"; // wave2-B2
import { ToolConnections } from "./ToolConnections"; // wave3-B2

/** What GET /api/github/connections returns. Never a key, a webhook secret or a token: only whether each secret is set. */
export interface ConnectionsView {
  connections: (GitHubAppConnection & { secrets: { name: string; label: string; set: boolean; updatedAt?: string; updatedBy?: string }[];
    installations: GitHubInstallationRecord[] })[];
  bindings: RepositoryBinding[];
  requiredPermissions: Record<string, string>;
  legacyTokenConfigured: boolean;
  credentials: { cached: number; minted: number };
  // wave2-B1: event health per connection
  webhooks?: Record<string, WebhookHealth>;
}
interface WebhookHealth { secretSet: boolean; received: number; processed: number; ignored: number; failed: number; waiting: number; lastDeliveryAt: string | null;
  rejected: number; lastRejectedAt: string | null; lastPingAt: string | null; polling: { intervalMs: number; lastPollAt: string | null } }

const PERMISSION_WORDS: Record<string, string> = { metadata: "Metadata", contents: "Contents", pull_requests: "Pull requests", actions: "Actions", checks: "Checks", statuses: "Commit statuses", workflows: "Workflows" };
const permissionWords = (name: string) => PERMISSION_WORDS[name] ?? name.replace(/_/g, " ");
const HEALTH: Record<GitHubInstallationRecord["state"], { tone: string; label: string }> = {
  active: { tone: "done", label: "Healthy" }, suspended: { tone: "attention", label: "Suspended" }, removed: { tone: "attention", label: "Removed" },
};
export const BINDING_WORDS: Record<RepositoryBinding["state"], string> = { bound: "Bound", unavailable: "Unavailable", revoked: "Unbound" };

/**
 * Settings → Connections (wave1-B5): the GitHub App Studio acts as, its installations' health and permissions, and which
 * repositories are bound.
 */
export function Connections() {
  const [view, error, reload] = useApi<ConnectionsView>("/github/connections");
  return (
    <Page title="Connections" subtitle="Connect a GitHub App so Studio can import repositories and open draft pull requests with short-lived, repository-scoped credentials. The App's key never leaves this server.">
      {error && <div className="errbox">{error}</div>}
      {!view ? <Empty>Loading…</Empty> : <div className="stack">
        {view.connections.filter(c => c.state === "active").map(c => <ConnectionCard key={c.id} connection={c} view={view} reload={reload} />)}
        {!view.connections.some(c => c.state === "active") && <RegisterApp reload={reload} />}
        <PersonalGitHubSettings />
        <Card title="Legacy token delivery">
          <p className="muted" style={{ marginTop: 0 }}>Repositories that are not bound to the App deliver draft pull requests with the GitHub CLI account chosen above, when there is one, else with the server-wide
            <span className="mono"> DEVSTUDIO_GITHUB_TOKEN</span>. A repository the App manages never uses it.</p>
          {view.legacyTokenConfigured ? <Badge tone="attention">Configured on this server</Badge> : <Badge tone="neutral">Not configured</Badge>}
        </Card>
        {view.connections.some(c => c.state === "revoked") && <Disclosure summary={`Disconnected Apps (${view.connections.filter(c => c.state === "revoked").length})`}>
          {view.connections.filter(c => c.state === "revoked").map(c => <p key={c.id} className="dim">{c.slug} (App {c.appId}) on {c.host}, disconnected {ago(c.revokedAt)}{c.revokedBy ? ` by ${c.revokedBy}` : ""}</p>)}
        </Disclosure>}
      </div>}
      <ModelProviders /> {/* wave2-B2 */}
      <ToolConnections /> {/* wave3-B2 */}
    </Page>
  );
}

function RegisterApp({ reload }: { reload: () => void }) {
  const [draft, setDraft] = useState({ host: "github.com", appId: "", slug: "", expectedOwner: "", privateKey: "", webhookSecret: "" });
  const { busy, run } = useAction();
  const set = (k: keyof typeof draft) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft({ ...draft, [k]: e.target.value });
  const save = () => run("Connect the GitHub App", () => api("/github/connections", { ...draft, appId: draft.appId.trim() }),
    () => { setDraft(d => ({ ...d, privateKey: "", webhookSecret: "" })); reload(); });
  return (
    <Card title="Register a GitHub App">
      <p className="muted" style={{ marginTop: 0 }}>Create a private App owned by your organization with Metadata read, Contents read and write, Pull requests read and write,
        and Actions, Checks and Commit statuses read (so Studio can show CI on its drafts).
        Install it on the repositories Studio may work on, then register it here. Studio checks the key with GitHub before it stores it.</p>
      <div className="grid g2" style={{ gap: "0 12px" }}>
        <Field label="GitHub host"><input value={draft.host} onChange={set("host")} /></Field>
        <Field label="App ID"><input value={draft.appId} inputMode="numeric" placeholder="123456" onChange={set("appId")} /></Field>
        <Field label="App slug" hint="The name in the App's github.com/apps/ address"><input value={draft.slug} placeholder="acme-dev-studio" onChange={set("slug")} /></Field>
        <Field label="Organization" hint="Only installations on this account are accepted"><input value={draft.expectedOwner} placeholder="acme" onChange={set("expectedOwner")} /></Field>
      </div>
      <Field label="Private key" hint="The .pem file GitHub downloaded. Stored encrypted; it is never shown again.">
        <textarea aria-label="Private key" className="mono" rows={4} value={draft.privateKey} onChange={set("privateKey")} placeholder="-----BEGIN RSA PRIVATE KEY-----" autoComplete="off" spellCheck={false} />
      </Field>
      <Field label="Webhook secret (optional)" hint={<>Studio checks every GitHub event against it. Point the App's webhook at <span className="mono">{location.origin}/api/github/webhooks</span>; without a public address, Studio polls instead.</>}><input type="password" value={draft.webhookSecret} onChange={set("webhookSecret")} autoComplete="off" /></Field>
      <Btn kind="primary" disabled={!draft.appId.trim() || !draft.slug.trim() || !draft.privateKey.trim()} busy={busy === "Connect the GitHub App"} onClick={save}>Connect</Btn>
    </Card>
  );
}

function ConnectionCard({ connection: c, view, reload }: { connection: ConnectionsView["connections"][number]; view: ConnectionsView; reload: () => void }) {
  const { busy, run } = useAction();
  const [installationId, setInstallationId] = useState("");
  const refresh = () => run("Refresh", () => api(`/github/connections/${c.id}/refresh`, {}), reload);
  const revoke = () => { if (confirm(`Disconnect ${c.slug}? Studio forgets its key and webhook secret, and every repository bound through it stops delivering. Nothing changes on GitHub.`)) run("Disconnect", () => api(`/github/connections/${c.id}/revoke`, {}), reload); };
  return (
    <Card title={<>{c.slug} <span className="dim" style={{ fontWeight: 400 }}>App {c.appId} on {c.host}</span></>}
      extra={<div className="row gap"><Btn small busy={busy === "Refresh"} onClick={refresh}>Refresh</Btn><Btn small kind="danger" busy={busy === "Disconnect"} onClick={revoke}>Revoke</Btn></div>}>
      <KV items={[
        ["Organization", c.expectedOwner ?? <span className="dim">Any account</span>],
        ["Secrets", <span className="row gap wrap">{c.secrets.map(s => <span key={s.name}>{s.label} {s.set ? <Badge tone="done">Set</Badge> : <Badge tone="neutral">Not set</Badge>}</span>)}</span>],
        ["Credentials", `${plural(view.credentials.cached, "short-lived token")} cached · key generation ${c.keyGeneration}`],
        ["GitHub events", <EventHealth health={view.webhooks?.[c.id]} />], // wave2-B1
      ]} />
      <SecretReplace connectionId={c.id} reload={reload} />
      <h4>Installations</h4>
      {!c.installations.length && <Empty>No installation yet. Install the App on your organization, then add its installation ID.</Empty>}
      <div className="stack">{c.installations.map(i => <InstallationBlock key={i.id} installation={i} view={view} reload={reload} />)}</div>
      <div className="row gap wrap" style={{ marginTop: 10, alignItems: "flex-end" }}>
        <Field label="Installation ID" hint="The number at the end of the installation's settings address"><input value={installationId} inputMode="numeric" onChange={e => setInstallationId(e.target.value)} /></Field>
        <Btn small disabled={!installationId.trim()} busy={busy === "Add installation"}
          onClick={() => run("Add installation", () => api(`/github/connections/${c.id}/installations`, { installationId: installationId.trim() }), () => { setInstallationId(""); reload(); })}>Add installation</Btn>
      </div>
    </Card>
  );
}

/** wave2-B1: whether GitHub's events arrive, what was refused, and polling, in one line each. */
function EventHealth({ health: h }: { health?: WebhookHealth }) {
  if (!h) return <span className="dim">—</span>;
  const polling = h.polling.intervalMs ? `Polling open drafts every ${Math.round(h.polling.intervalMs / 1000)} s${h.polling.lastPollAt ? `, last ${ago(h.polling.lastPollAt)}` : ""}` : "Polling only when asked";
  return <div className="stack" style={{ gap: 2 }}>
    <span>{!h.secretSet ? "No webhook secret, so events are refused." : h.received ? `${plural(h.received, "event")} received, last ${ago(h.lastDeliveryAt ?? undefined)}` : h.lastPingAt ? `Connected (GitHub's test event arrived ${ago(h.lastPingAt)}); no events yet` : "No events received yet"}
      {h.failed ? <> · <Badge tone="attention">{h.failed} could not be applied</Badge></> : null}</span>
    {h.rejected > 0 && <span className="dim">{plural(h.rejected, "request")} refused for a bad signature, last {ago(h.lastRejectedAt ?? undefined)}</span>}
    <span className="dim">{polling}</span>
  </div>;
}

function SecretReplace({ connectionId, reload }: { connectionId: string; reload: () => void }) {
  const [name, setName] = useState<"" | "github-app-private-key" | "github-webhook-secret">("");
  const [value, setValue] = useState("");
  const { busy, run } = useAction();
  useEffect(() => { if (!name) setValue(""); }, [name]);
  return <Disclosure summary="Rotate the key or webhook secret">
    <div className="stack">
      <Field label="Which secret"><select value={name} onChange={e => setName(e.target.value as typeof name)}>
        <option value="">Choose…</option><option value="github-app-private-key">Private key</option><option value="github-webhook-secret">Webhook secret</option></select></Field>
      {name && <Field label="New value" hint={name === "github-app-private-key" ? "Studio checks the new key with GitHub, then drops every cached token." : undefined}>
        {name === "github-app-private-key"
          ? <textarea aria-label="New private key" className="mono" rows={4} value={value} onChange={e => setValue(e.target.value)} autoComplete="off" spellCheck={false} />
          : <input type="password" value={value} onChange={e => setValue(e.target.value)} autoComplete="off" />}
      </Field>}
      <div><Btn small kind="primary" disabled={!name || !value.trim()} busy={busy === "Replace"}
        onClick={() => run("Replace", () => api(`/github/connections/${connectionId}/secrets/${name}`, { value }, "PUT"), () => { setName(""); reload(); })}>Replace</Btn></div>
    </div>
  </Disclosure>;
}

function InstallationBlock({ installation: i, view, reload }: { installation: GitHubInstallationRecord; view: ConnectionsView; reload: () => void }) {
  const { busy, run } = useAction();
  const health = HEALTH[i.state];
  const boundIds = new Map(view.bindings.filter(b => b.connectionId === i.connectionId && b.installationId === i.installationId && b.state !== "revoked").map(b => [b.githubRepositoryId, b]));
  const importOne = (id: number) => run("Import", () => api("/github/import", { connectionId: i.connectionId, installationId: i.installationId, githubRepositoryIds: [id] }), reload);
  return (
    <div className="owner-block" style={{ borderTop: "1px solid var(--line, #e5e5e5)", paddingTop: 12 }}>
      <div className="row gap wrap" style={{ justifyContent: "space-between" }}>
        <div><b>{i.account.login}</b> <span className="dim mono">#{i.installationId}</span> <Badge tone={health.tone}>{health.label}</Badge></div>
        <span className="dim">checked {ago(i.verifiedAt)}</span>
      </div>
      {i.detail && <div className={i.state === "active" ? "note" : "warnbox"} style={{ marginTop: 8 }}>{i.detail}</div>}
      <Disclosure summary={i.missingPermissions.length ? `Permissions (${i.missingPermissions.length} missing)` : "Permissions"}>
        <Table rows={Object.entries(view.requiredPermissions).map(([name, level]) => ({ name, level, granted: i.permissions[name] }))} cols={[
          { k: "name", h: "Permission", r: row => permissionWords(row.name) },
          { k: "level", h: "Studio needs", r: row => row.level },
          { k: "granted", h: "Granted", r: row => row.granted ?? <span className="dim">none</span> },
          { k: "ok", h: "", r: row => i.missingPermissions.includes(`${row.name}:${row.level}`) ? <Badge tone="attention">Missing</Badge> : <Badge tone="done">OK</Badge> }]} />
      </Disclosure>
      {i.state === "active" && <Table rows={i.repositories} empty="The installation lists no repositories." cols={[
        { k: "name", h: "Repository", r: r => <><b>{r.owner}/{r.name}</b>{r.private ? <span className="dim"> · private</span> : null}</> },
        { k: "bound", h: "In Studio", r: r => boundIds.get(r.id) ? <Badge tone={boundIds.get(r.id)!.state === "bound" ? "done" : "attention"}>{BINDING_WORDS[boundIds.get(r.id)!.state]}</Badge>
          : <Btn small busy={busy === "Import"} onClick={() => importOne(r.id)}>Import</Btn> }]} />}
    </div>
  );
}

/** Work's "Import from GitHub" beside local folders: pick a repository an active installation lists and bind it. */
export function GitHubImportPicker({ attach, close, projectId }: { attach: (repository: { id: string; name: string; kind: "git" | "directory"; path: string }) => void; close: () => void;
  /** the project an imported repository joins */ projectId?: string }) {
  const [view] = useApi<ConnectionsView>("/github/connections");
  const { busy, run } = useAction();
  // one choice per repository: when two installations reach it, the one granting everything Studio needs
  const all = (view?.connections ?? []).filter(c => c.state === "active").flatMap(c => c.installations.filter(i => i.state === "active")
    .sort((a, b) => a.missingPermissions.length - b.missingPermissions.length)
    .flatMap(i => i.repositories.map(r => ({ connectionId: c.id, installationId: i.installationId, repo: r,
      binding: view!.bindings.find(b => b.connectionId === c.id && b.githubRepositoryId === r.id && b.state === "bound") }))));
  const choices = all.filter((choice, n) => all.findIndex(other => other.connectionId === choice.connectionId && other.repo.id === choice.repo.id) === n);
  const pick = (choice: typeof choices[number]) => run("Import from GitHub", async () => {
    const [binding] = await api<RepositoryBinding[]>("/github/import", { connectionId: choice.connectionId, installationId: choice.installationId, githubRepositoryIds: [choice.repo.id], projectId });
    const repos = await api<{ id: string; name: string; kind: "git" | "directory"; path: string }[]>("/repositories");
    return repos.find(r => r.id === binding.repositoryId)!;
  }, attach);
  return <div className="stack" style={{ marginBlock: 10 }}>
    {!view ? <span className="dim">Loading GitHub repositories…</span> : !choices.length ? <Empty>The connected App's installations list no repositories.</Empty> :
      <div className="folder-list" aria-label="GitHub repositories">{choices.map(choice =>
        <button type="button" key={`${choice.installationId}:${choice.repo.id}`} disabled={!!busy} onClick={() => pick(choice)}>
          {choice.repo.owner}/{choice.repo.name}{choice.binding ? " (already imported)" : ""}</button>)}</div>}
    <div><Btn small onClick={close}>Close</Btn></div>
  </div>;
}

/** Whether any active App connection exists (Work shows "Import from GitHub" only then). */
export function useGitHubConnected() {
  const [view] = useApi<ConnectionsView>("/github/connections");
  return !!view?.connections.some(c => c.state === "active" && c.installations.some(i => i.state === "active"));
}

/**
 * Which credential publishes draft pull requests for repositories the App does not manage, on a desktop controller: the active
 * GitHub CLI account on this computer, or the configured token. Hidden where personal GitHub is not available.
 */
export function PersonalGitHubSettings() {
  const [settings, error, reload] = useApi<{ enabled: boolean; account: string | null }>("/settings/personal-github");
  const [login, setLogin] = useState("");
  const { run, busy } = useAction();
  const select = (account: string | null) => run("Save GitHub account", () => api("/settings/personal-github", { account }, "PUT"), () => { setLogin(""); void reload(); });
  if (error) return <p role="alert">{error}</p>;
  if (!settings?.enabled) return null;
  return <Card title="GitHub pull request publishing">
    <p>Credential source · {settings.account ? "GitHub CLI · " + settings.account : "Configured token"}</p>
    <Field label="GitHub.com login" hint="Use the active gh account on this computer. On Windows, sign in inside the selected WSL distro.">
      <input aria-label="GitHub.com login" value={login} onChange={e => setLogin(e.target.value)} />
    </Field>
    <div className="row gap">
      <Btn disabled={!!busy || !login.trim()} onClick={() => select(login.trim())}>Use GitHub CLI account</Btn>
      {settings.account && <Btn disabled={!!busy} onClick={() => select(null)}>Use configured token</Btn>}
    </div>
  </Card>;
}
