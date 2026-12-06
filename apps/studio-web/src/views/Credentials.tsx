import React, { useState } from "react";
import { credentialAgents, credentialVariables, loginCommands, validRunnerSource,
  type CredentialAgent, type CredentialCheck, type CredentialRunner } from "../../../../packages/contracts/runner-credentials";
import { api } from "../api";
import { useApi } from "../hooks";
import { Badge, Btn, Card, Empty, ErrorBox, Loading, Page } from "../ui";
import { ProviderKeys, type ModelConnectionsView } from "./ModelProviders";

const names = { codex: "Codex", claude: "Claude Code", opencode: "OpenCode", pi: "Pi" };

export function Credentials() {
  const [view, error, refresh] = useApi<{ runners: CredentialRunner[] }>("/runner-credentials");
  const [models, modelError, reloadKeys] = useApi<ModelConnectionsView>("/model-connections");
  const [selected, setSelected] = useState("");
  const runner = selected ? view?.runners.find(r => r.id === selected) : view?.runners[0];
  if (error) return <div className="page"><ErrorBox error={error} /><Btn onClick={refresh}>Refresh</Btn></div>;
  if (!view) return <Loading />;
  return <Page title="Credentials" subtitle="Choose how each agent signs in on a runner. Saved changes apply to the next attempt."
    actions={<Btn small onClick={() => { void refresh(); void reloadKeys(); }}>Refresh</Btn>}>
    <div className="stack">
      <Card title="Runner credentials" extra={runner && <Badge tone={runner.online ? "done" : "attention"}>{runner.online ? "Available" : "Unavailable"}</Badge>}>
        <div className="row gap wrap credential-picker">
          <label htmlFor="credential-runner">Runner</label>
          <select id="credential-runner" value={runner?.id ?? ""} onChange={e => setSelected(e.target.value)}>
            {!runner && <option value="">Choose a runner</option>}
            {view.runners.map(r => <option value={r.id} key={r.id}>{r.id} · {r.local ? "Local" : "Remote"} {r.docker ? "Docker" : "native"}</option>)}
          </select>
        </div>
        {!runner ? <Empty>Choose a registered runner.</Empty> : <>
          <p className="muted credential-help">{runner.docker
            ? "Docker uses variables on the worker. A local Docker profile with a model proxy takes priority. Login files stay on the host."
            : runner.local ? "Use a CLI login, an environment variable, or a saved API key with the provider’s default address. Add keys below."
              : "Sign in on this worker or set a variable in its daemon environment. Studio sends only the credential selection to the worker."}</p>
          {credentialAgents.map(agent => <CredentialRow key={runner.id + "/" + agent} runner={runner} agent={agent} models={models}
            refresh={refresh} reloadKeys={reloadKeys} />)}
          <p className="muted credential-help">Automatic uses the runner’s existing configuration. Test checks local availability and known login expiry.
            Testing a saved API key also contacts the provider.</p>
        </>}
      </Card>
      <ProviderKeys runners={view.runners} view={models} error={modelError} reload={reloadKeys} />
    </div>
  </Page>;
}

function CredentialRow({ runner, agent, models, refresh, reloadKeys }: {
  runner: CredentialRunner; agent: CredentialAgent; models: ModelConnectionsView | null; refresh: () => Promise<void>; reloadKeys: () => Promise<void>;
}) {
  const name = names[agent];
  const saved = runner.sources[agent] ?? "auto";
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState<"test" | "save" | "sign-in">();
  const [message, setMessage] = useState<{ text: string; ok?: boolean; source: string; revision?: number }>();
  const source = draft ?? saved;
  const dirty = source !== saved;
  const multi = agent === "pi" || agent === "opencode";
  const login = source === "login" || source.startsWith("login:");
  const keyRef = source.startsWith("connection:");
  const keys = runner.local && !runner.docker ? models?.connections.filter(c => c.state === "active" && c.key.set &&
    models.providers[c.provider].harnesses.includes(agent) && (!c.baseUrl || c.baseUrl === models.providers[c.provider].baseUrl)) ?? [] : [];
  const key = keys.find(c => source === "connection:" + c.id);
  const valid = keyRef ? !!key : validRunnerSource(agent, source, runner.docker, runner.mac);
  const command = loginCommands[agent].join(" ");
  const choose = (ref: string) => { setDraft(ref === saved ? undefined : ref); setMessage(undefined); };
  const perform = async (action: "test" | "save" | "sign-in") => {
    setBusy(action); setMessage(undefined);
    const target = { runnerId: runner.id, agent };
    try {
      if (action === "save") {
        await api("/runner-credentials", { ...target, source, revision: runner.revision }, "PUT");
        await refresh();
        setDraft(undefined);
        setMessage({ text: "Saved for future attempts.", source });
      } else if (action === "sign-in") {
        const { opened } = await api<{ opened: boolean }>("/runner-credentials/sign-in", target);
        const ref = login ? source : agent === "claude" && runner.mac ? "login:keychain" : "login";
        choose(ref);
        setMessage({ text: opened ? "Finish in the terminal, then test and save this login." : "Open a terminal and use the command below.", source: ref });
      } else {
        const result = await api<CredentialCheck>("/runner-credentials/test", { ...target, source });
        setMessage({ ok: result.ok, text: result.detail, source, revision: key?.revision });
        if (keyRef) await reloadKeys();
      }
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : "Try again.", source });
    } finally { setBusy(undefined); }
  };
  const feedback = message?.source === source && (message.revision === undefined || message.revision === key?.revision) ? message : undefined;
  return <section aria-label={name + " credentials"} className="credential-row">
    <div className="credential-agent"><strong>{name}</strong>
      {dirty ? <Badge tone="attention">Unsaved</Badge> : !runner.docker && <span className="muted">{runner.installed.includes(agent) ? "CLI detected" : "CLI not detected"}</span>}
    </div>
    <div className="credential-choice">
      <select disabled={!!busy} aria-label={name + " credential"} value={multi && login ? "login" : source} onChange={e => choose(e.target.value)}>
        <option value="auto">Automatic</option>
        {!runner.docker && <option value="login">CLI login{agent === "claude" ? " file" : ""}</option>}
        {agent === "claude" && runner.mac && !runner.docker && <option value="login:keychain">CLI login · macOS Keychain</option>}
        {keyRef && !key && <option value={source} disabled>Unavailable API key</option>}
        {keys.length > 0 && <optgroup label="Saved API keys">{keys.map(c =>
          <option key={c.id} value={"connection:" + c.id}>{c.name} · {models?.providers[c.provider].label}</option>)}</optgroup>}
        <optgroup label="Runner environment">{credentialVariables[agent].map(v => validRunnerSource(agent, "env:" + v, runner.docker, runner.mac)
          ? <option key={v} value={"env:" + v}>{v}</option> : null)}</optgroup>
      </select>
      {multi && login && <input aria-label={name + " login provider"} placeholder="Provider ID if multiple accounts" value={source.slice(6)}
        disabled={!!busy} onChange={e => choose(e.target.value ? "login:" + e.target.value : "login")} />}
    </div>
    <div className="row gap wrap credential-actions">
      {runner.canSignIn && <Btn small kind="ghost" disabled={!!busy} busy={busy === "sign-in"} onClick={() => perform("sign-in")}>Sign in</Btn>}
      <Btn small disabled={!!busy || !runner.online || !valid} busy={busy === "test"} onClick={() => perform("test")}>Test</Btn>
      <Btn small kind="primary" disabled={!!busy || !dirty || !valid} busy={busy === "save"} onClick={() => perform("save")}>Save</Btn>
      {dirty && <Btn small kind="ghost" disabled={!!busy} onClick={() => choose(saved)}>Undo</Btn>}
    </div>
    <div className="credential-details" aria-live="polite">
      {feedback && <div className="row gap">{feedback.ok !== undefined && <Badge tone={feedback.ok ? "done" : "attention"}>{feedback.ok ? "Passed" : "Check setup"}</Badge>}{feedback.text}</div>}
      {!valid && <div className="credential-warning">{keyRef ? "Choose another key or restore the runner default." : "Choose a valid source or enter a lowercase provider ID."}</div>}
      {login && <div>Sign-in command on this runner · <code>{command}</code>{agent === "pi" && <> and enter <code>/login</code></>}.</div>}
      {keyRef && key && <div>The agent receives this key in its private environment. Use only on a trusted machine.</div>}
    </div>
  </section>;
}
