import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";

/** Fetch + optional polling. Returns [data, error, reload]. */
export function useApi<T = any>(path: string | null, opts: { poll?: number; deps?: unknown[] } = {}) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const load = useCallback(async () => {
    if (!path) return;
    try { const d = await api<T>(path); if (alive.current) { setData(d); setError(null); } }
    catch (e: any) { if (alive.current) setError(e.message); }
  }, [path]);
  useEffect(() => {
    alive.current = true; void load();
    const t = opts.poll ? setInterval(load, opts.poll) : undefined;
    return () => { alive.current = false; if (t) clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, opts.poll, ...(opts.deps ?? [])]);
  return [data, error, load] as const;
}

/** Server-sent events from the evidence ledger. */
export function useEventStream(url: string | null, max = 400) {
  const [events, setEvents] = useState<any[]>([]);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    setEvents([]);
    if (!url) return;
    const es = new EventSource(url);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = (m) => { try { const e = JSON.parse(m.data); setEvents((xs) => (xs.some((x) => x.eventId === e.eventId) ? xs : [...xs, e].slice(-max))); } catch { /* ignore */ } };
    return () => es.close();
  }, [url, max]);
  return { events, connected };
}

/** Run an async action with busy/error state + toast. */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const run = useCallback(async <T,>(label: string, fn: () => Promise<T>, onOk?: (v: T) => void) => {
    setBusy(label);
    try { const v = await fn(); onOk?.(v); toast(`${label} ✓`, "ok"); return v; }
    catch (e: any) { toast(`${label}: ${e.message}`, "err"); return undefined; }
    finally { setBusy(null); }
  }, []);
  return { busy, run };
}

type Toast = { id: number; text: string; kind: "ok" | "err" | "info" };
let listeners: ((t: Toast[]) => void)[] = [];
let toasts: Toast[] = [];
export function toast(text: string, kind: Toast["kind"] = "info") {
  const t = { id: Date.now() + Math.random(), text, kind };
  toasts = [...toasts, t].slice(-4); listeners.forEach((l) => l(toasts));
  setTimeout(() => { toasts = toasts.filter((x) => x.id !== t.id); listeners.forEach((l) => l(toasts)); }, kind === "err" ? 7000 : 3500);
}
export function useToasts() {
  const [t, setT] = useState<Toast[]>(toasts);
  useEffect(() => { listeners.push(setT); return () => { listeners = listeners.filter((l) => l !== setT); }; }, []);
  return t;
}

/** Hash router. `route` is the first path segment, `rest` the remaining segments, `q` the query string. */
export function useHashRoute(): [string, Record<string, string>, (to: string) => void, string[]] {
  const parse = () => {
    const h = location.hash.replace(/^#\/?/, ""); const [p, q] = h.split("?");
    const [route, ...rest] = (p || "work").split("/").filter(Boolean);
    return [route ?? "work", Object.fromEntries(new URLSearchParams(q ?? "")), rest.map(decodeURIComponent)] as const;
  };
  const [r, setR] = useState(parse);
  useEffect(() => { const f = () => setR(parse()); addEventListener("hashchange", f); return () => removeEventListener("hashchange", f); }, []);
  return [r[0], r[1], (to: string) => { location.hash = "/" + to; }, r[2]];
}

/** Move to another route without leaving the old one in the browser history (used by redirects). */
export const replaceRoute = (to: string) => { location.replace(`#/${to}`); };
