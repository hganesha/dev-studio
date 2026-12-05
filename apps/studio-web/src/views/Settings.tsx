import React, { useState } from "react";
import { api } from "../api";
import { useApi, useAction } from "../hooks";
import { Btn, Card, Field, EmbeddedPage, Tabs } from "../ui";
import { Repositories } from "./Repositories";
import { Registry } from "./Registry";
import { Governance } from "./Governance";
import { ModelTiers } from "./ModelTiers";
import { Environments } from "./Environments";
import { Prompts } from "./Prompts";

const TABS = [
  { id: "repositories", label: "Repositories" },
  { id: "registry", label: "Registry and scanners" },
  { id: "model-tiers", label: "Model tiers" },
  { id: "environments", label: "Environments" },
  { id: "prompts", label: "Prompts" },
  { id: "governance", label: "Governance" },
];

function PersonalGitHubSettings() {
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

/**
 * Where the rarely used inspectors live: repositories, the component registry and scanners, model tiers, prompts, policy and the event
 * ledger. The page heading is "Settings"; each tab shows its description without a second heading.
 */
export function Settings({ section, q, go }: { section?: string; q: Record<string, string>; go: (to: string) => void }) {
  const tab = TABS.some(t => t.id === section) ? section! : "repositories";
  return (
    <div className="settings">
      <div className="settings-head">
        <h1>Settings</h1>
        <Tabs value={tab} onChange={id => go(`settings/${id}`)} tabs={TABS} />
      </div>
      <div className="settings-body"><EmbeddedPage.Provider value={true}>
        {tab === "repositories" && <><Repositories q={q} go={go} /><PersonalGitHubSettings /></>}
        {tab === "registry" && <Registry q={q} go={go} />}
        {tab === "model-tiers" && <ModelTiers />}
        {tab === "environments" && <Environments />}
        {tab === "prompts" && <Prompts q={q} go={go} />}
        {tab === "governance" && <Governance />}
      </EmbeddedPage.Provider></div>
    </div>
  );
}
