import React from "react";
import { Tabs } from "../ui";
import { Repositories } from "./Repositories";
import { Registry } from "./Registry";
import { Governance } from "./Governance";

const TABS = [
  { id: "repositories", label: "Repositories" },
  { id: "registry", label: "Registry and scanners" },
  { id: "governance", label: "Governance" },
];

/** Where the rarely used inspectors live: repositories, the component registry and scanners, policy and the event ledger. */
export function Settings({ section, q, go }: { section?: string; q: Record<string, string>; go: (to: string) => void }) {
  const tab = TABS.some(t => t.id === section) ? section! : "repositories";
  return (
    <div className="settings">
      <div className="settings-head">
        <h1>Settings</h1>
        <Tabs value={tab} onChange={id => go(`settings/${id}`)} tabs={TABS} />
      </div>
      <div className="settings-body">
        {tab === "repositories" && <Repositories q={q} go={go} />}
        {tab === "registry" && <Registry q={q} go={go} />}
        {tab === "governance" && <Governance />}
      </div>
    </div>
  );
}
