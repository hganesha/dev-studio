import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { useApi, useHashRoute } from "./hooks";
import { cx, Toasts } from "./ui";
import { Launchpad } from "./views/Launchpad";
import { Repositories } from "./views/Repositories";
import { Planning } from "./views/Planning";
import { EnvironmentCenter } from "./views/EnvironmentCenter";
import { Cockpit } from "./views/Cockpit";
import { Changes } from "./views/Changes";
import { Integration } from "./views/Integration";
import { Runners } from "./views/Runners";
import { Registry } from "./views/Registry";
import { Governance } from "./views/Governance";

const I = (d: string) => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>;
const NAV: { g: string; items: { id: string; label: string; icon: React.ReactNode; el: React.FC<{ q: Record<string, string>; go: (to: string) => void }> }[] }[] = [
  { g: "Workspace", items: [
    { id: "launchpad", label: "Launchpad", icon: I("M3 11l9-8 9 8M5 10v10h14V10"), el: Launchpad },
    { id: "repositories", label: "Repositories", icon: I("M4 4h12l4 4v12H4zM8 10h8M8 14h8M8 18h5"), el: Repositories },
    { id: "planning", label: "Design & Planning", icon: I("M4 5h6v6H4zM14 5h6v6h-6zM9 15h6v6H9zM7 11v2h10v-2M12 13v2"), el: Planning },
  ] },
  { g: "Execution", items: [
    { id: "environments", label: "Environment Center", icon: I("M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5"), el: EnvironmentCenter },
    { id: "cockpit", label: "Agent Cockpit", icon: I("M4 6h16v10H4zM8 20h8M12 16v4M8 10l2 2-2 2M13 14h3"), el: Cockpit },
    { id: "changes", label: "Changes & Evidence", icon: I("M6 3v12M18 9v12M6 15a3 3 0 100 6 3 3 0 000-6zM18 3a3 3 0 100 6 3 3 0 000-6zM6 9c6 0 12 0 12 0"), el: Changes },
    { id: "integration", label: "Integration & Delivery", icon: I("M6 3v6a6 6 0 006 6h6M15 12l3 3-3 3M6 21v-6"), el: Integration },
  ] },
  { g: "Platform", items: [
    { id: "runners", label: "Runner Center", icon: I("M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01"), el: Runners },
    { id: "registry", label: "Registry", icon: I("M4 7l8-4 8 4-8 4zM4 12l8 4 8-4M4 17l8 4 8-4"), el: Registry },
    { id: "governance", label: "Governance", icon: I("M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM9 12l2 2 4-4"), el: Governance },
  ] },
];

function ThemeToggle() {
  const [theme, setTheme] = useState<string>(document.documentElement.dataset.theme ?? "dark");
  const flip = () => {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next; try { localStorage.setItem("ds-theme", next); } catch { /* private mode */ }
    setTheme(next);
  };
  return <button className="btn sm ghost theme-toggle" onClick={flip} aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}>{theme === "dark" ? "☾ Dark" : "☀ Light"}</button>;
}

function App() {
  const [route, q, go] = useHashRoute();
  const [ov, err] = useApi<any>("/overview", { poll: 8000 });
  const item = NAV.flatMap((g) => g.items).find((i) => i.id === route) ?? NAV[0].items[0];
  const View = item.el;
  return (
    <div className="shell">
      <aside className="side">
        <div className="brand"><div className="brand-mark">DS</div><div><b>Dev Studio</b></div></div>
        <nav className="nav">
          {NAV.map((g) => <React.Fragment key={g.g}><div className="nav-g">{g.g}</div>{g.items.map((i) => <a key={i.id} href={`#/${i.id}`} className={cx(item.id === i.id && "on")}>{i.icon}{i.label}</a>)}</React.Fragment>)}
        </nav>
        <div className="side-foot">
          <div className="row gap" title={ov ? `Supervisor: ${ov.supervisor} · ${ov.counts.events} events · ${ov.edition}` : undefined}>
            <span className={cx("dot", ov ? "ok" : err ? "bad" : "")} />
            {ov ? (ov.counts.activeExecutions > 0 ? `${ov.counts.activeExecutions} running` : "Connected") : err ? "Can't reach the server" : "Connecting…"}
          </div>
          <ThemeToggle />
        </div>
        </aside>
      <main className="main"><View q={q} go={go} key={item.id} /></main>
      <Toasts />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
