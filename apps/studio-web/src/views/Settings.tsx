import React from "react";
import { EmbeddedPage, Tabs } from "../ui";
import { Repositories } from "./Repositories";
import { Registry } from "./Registry";
import { Governance } from "./Governance";
import { ModelTiers } from "./ModelTiers";
import { Environments } from "./Environments";
import { Prompts } from "./Prompts";
import { Connections } from "./Connections";

const TABS = [
  { id: "repositories", label: "Repositories" },
  { id: "registry", label: "Registry and scanners" },
  { id: "model-tiers", label: "Model tiers" },
  { id: "environments", label: "Environments" },
  { id: "prompts", label: "Prompts" },
  { id: "governance", label: "Governance" },
  { id: "connections", label: "Connections" }, // wave1-B5; track B2 regroups Settings and keeps a Connections section
];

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
        {tab === "repositories" && <Repositories q={q} go={go} />}
        {tab === "registry" && <Registry q={q} go={go} />}
        {tab === "model-tiers" && <ModelTiers />}
        {tab === "environments" && <Environments />}
        {tab === "prompts" && <Prompts q={q} go={go} />}
        {tab === "governance" && <Governance />}
        {tab === "connections" && <Connections />}
      </EmbeddedPage.Provider></div>
    </div>
  );
}
