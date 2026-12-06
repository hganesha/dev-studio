import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { api } from "./api";
import { replaceRoute, useApi, useHashRoute } from "./hooks";
import { cx, Loading, Page, Toasts } from "./ui";
import { Launchpad } from "./views/Launchpad";
import { Initiative } from "./views/Initiative";
import { EnvironmentCenter } from "./views/EnvironmentCenter";
import { Runners } from "./views/Runners";
import { Settings } from "./views/Settings";

const I = (d: string) => <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>;
const NAV = [
  { id: "work", label: "Work", icon: I("M3 11l9-8 9 8M5 10v10h14V10") },
  { id: "environments", label: "Environments", icon: I("M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5") },
  { id: "runners", label: "Runners", icon: I("M4 4h16v6H4zM4 14h16v6H4zM8 7h.01M8 17h.01") },
  { id: "settings", label: "Settings", icon: I("M12 15a3 3 0 100-6 3 3 0 000 6zM19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z") },
];

const query = (q: Record<string, string>, drop: string[] = []) => {
  const p = new URLSearchParams(Object.entries(q).filter(([k]) => !drop.includes(k)));
  return p.size ? `?${p}` : "";
};

/** Where an old page-level route now lives. Plain strings are known up front; functions look the initiative up first. */
const LEGACY: Record<string, (q: Record<string, string>) => string | Promise<string>> = {
  launchpad: () => "work",
  repositories: q => `settings/projects${query(q)}`,
  registry: q => `settings/registry${query(q)}`,
  governance: () => "settings/governance",
  planning: async q => {
    const inits = await api<any[]>("/initiatives");
    const ini = q.plan ? inits.find(i => i.planId === q.plan) : inits.find(i => i.planId);
    return ini ? `work/${ini.id}/plan` : "work";
  },
  cockpit: async q => {
    const ex = q.ex ? await api<any>(`/executions/${q.ex}`).then(d => d.execution) : (await api<any[]>("/executions"))[0];
    const ini = ex && (await api<any[]>("/initiatives")).find(i => i.planId === ex.planId);
    return ini ? `work/${ini.id}/run?ex=${ex.executionId}` : "work";
  },
  changes: async q => {
    const ex = q.ex ? await api<any>(`/executions/${q.ex}`).then(d => d.execution) : (await api<any[]>("/executions"))[0];
    const ini = ex && (await api<any[]>("/initiatives")).find(i => i.planId === ex.planId);
    return ini ? `work/${ini.id}/review?ex=${ex.executionId}` : "work";
  },
  integration: async () => {
    const batch = (await api<any[]>("/integration/batches"))[0];
    return batch ? `work/${batch.initiativeId}/deliver` : "work";
  },
};

function Redirect({ route, q }: { route: string; q: Record<string, string> }) {
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => (LEGACY[route] ?? (() => "work"))(q)).catch(() => "work").then(to => { if (live) replaceRoute(to); });
    return () => { live = false; };
  }, [route, JSON.stringify(q)]);
  return <Page title="Opening…"><Loading /></Page>;
}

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
  const [route, q, go, rest] = useHashRoute();
  const [ov, err] = useApi<any>("/overview", { poll: 8000 });
  const nav = NAV.find(i => i.id === route)?.id ?? "work";
  const known = NAV.some(i => i.id === route);
  const view = !known ? <Redirect route={route} q={q} />
    : route === "work" ? (rest[0] ? <Initiative key={rest[0]} id={rest[0]} tab={rest[1]} q={q} go={go} /> : <Launchpad go={go} />)
    : route === "environments" ? <EnvironmentCenter q={q} go={go} />
    : route === "runners" ? <Runners q={q} />
    : <Settings section={rest[0]} q={q} go={go} />;
  return (
    <div className="shell">
      <aside className="side">
        <div className="brand"><div className="brand-mark">DS</div><div><b>Dev Studio</b></div></div>
        <nav className="nav">
          {NAV.map(i => <a key={i.id} href={`#/${i.id}`} className={cx(nav === i.id && "on")} aria-current={nav === i.id ? "page" : undefined}>{i.icon}{i.label}</a>)}
        </nav>
        <div className="side-foot">
          <div className="row gap" title={ov ? `Supervisor: ${ov.supervisor} · ${ov.counts.events} events · ${ov.edition}` : undefined}>
            <span className={cx("dot", ov ? "ok" : err ? "bad" : "")} />
            {ov ? (ov.counts.activeExecutions > 0 ? `${ov.counts.activeExecutions} running` : "Connected") : err ? "Can't reach the server" : "Connecting…"}
          </div>
          <ThemeToggle />
        </div>
      </aside>
      <main className="main">{view}</main>
      <Toasts />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
