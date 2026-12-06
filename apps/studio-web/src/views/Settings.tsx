import { Credentials } from "./Credentials";
import React, { useEffect } from "react";
import { replaceRoute } from "../hooks";
import { EmbeddedPage, Loading, Tabs } from "../ui";
import { Registry } from "./Registry";
import { Governance } from "./Governance";
import { Environments } from "./Environments";
import { Prompts } from "./Prompts";
import { Projects } from "./Projects";
import { Agents } from "./Agents";
import { Connections } from "./Connections";

const TABS = [
  { id: "projects", label: "Projects and repositories" },
  { id: "prompts", label: "Prompts" },
  { id: "agents", label: "Agents" },
  { id: "credentials", label: "Credentials" },
  { id: "environments", label: "Environments" },
  { id: "registry", label: "Registry and scanners" },
  { id: "connections", label: "Connections" },
  { id: "governance", label: "Governance" },
];

/** Where a tab that was renamed or merged now lives, so old `#/settings/<tab>` links keep working. */
export const SETTINGS_REDIRECTS: Record<string, string> = { repositories: "projects", "model-tiers": "agents" };

const query = (q: Record<string, string>) => {
  const p = new URLSearchParams(q);
  return p.size ? `?${p}` : "";
};

/**
 * Settings, grouped by what each part owns: projects and their repositories and defaults; prompts; agents (model tiers and
 * what each harness can do); environments; the registry and scanners; connections; governance (policy and the event
 * ledger). The page heading is "Settings"; each tab shows its description without a second heading.
 */
export function Settings({ section, q, go }: { section?: string; q: Record<string, string>; go: (to: string) => void }) {
  const moved = section ? SETTINGS_REDIRECTS[section] : undefined;
  useEffect(() => { if (moved) replaceRoute(`settings/${moved}${query(q)}`); }, [moved, JSON.stringify(q)]);
  if (moved) return <Loading />;
  const tab = TABS.some(t => t.id === section) ? section! : "projects";
  return (
    <div className="settings">
      <div className="settings-head tabs-wrap">
        <div className="row between gap wrap">
          <h1>Settings</h1>
          <a href="/api-docs/" target="_blank" rel="noopener noreferrer">API documentation ↗</a>
        </div>
        <Tabs value={tab} onChange={id => go(`settings/${id}`)} tabs={TABS} />
      </div>
      <div className="settings-body"><EmbeddedPage.Provider value={true}>
        {tab === "projects" && <Projects q={q} go={go} />}
        {tab === "prompts" && <Prompts q={q} go={go} />}
        {tab === "agents" && <Agents />}
        {tab === "credentials" && <Credentials />}
        {tab === "environments" && <Environments />}
        {tab === "registry" && <Registry q={q} go={go} />}
        {tab === "connections" && <Connections />}
        {tab === "governance" && <Governance />}
      </EmbeddedPage.Provider></div>
    </div>
  );
}
