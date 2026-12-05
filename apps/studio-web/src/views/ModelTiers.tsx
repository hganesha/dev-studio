import React, { useEffect, useState } from "react";
import { api } from "../api";
import { useAction, useApi } from "../hooks";
import { Btn, Card, ErrorBox, Loading, Page } from "../ui";

type Level = "low" | "medium" | "high";
type Choice = { model?: string; effort?: string };
type Table = Record<string, Record<Level, Choice>>;
interface TiersView { defaults: Table; stored: Partial<Table>; effective: Table; support: Record<string, { model: boolean; efforts: string[] }> }

const LEVELS: Level[] = ["low", "medium", "high"];
/** The harnesses a person picks from. The conformance fixture is a test harness and is not shown. */
const SHOWN = ["claude", "codex", "pi", "opencode"];
const NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", pi: "Pi", opencode: "OpenCode" };

/** Settings → Model tiers: per harness, the model and effort a low, medium or high step runs with. Stored on the server. */
export function ModelTiers() {
  const [view, error, load] = useApi<TiersView>("/settings/model-tiers");
  const [draft, setDraft] = useState<Table | null>(null);
  const { busy, run } = useAction();
  useEffect(() => { if (view) setDraft(structuredClone(view.effective)); }, [view]);
  if (error) return <ErrorBox error={error} />;
  if (!view || !draft) return <Loading />;
  const set = (harness: string, level: Level, field: keyof Choice, value: string) =>
    setDraft({ ...draft, [harness]: { ...draft[harness], [level]: { ...draft[harness][level], [field]: value || undefined } } });
  const changed = JSON.stringify(draft) !== JSON.stringify(view.effective);
  const differsFromDefault = (harness: string, level: Level) => JSON.stringify(draft[harness]?.[level] ?? {}) !== JSON.stringify(view.defaults[harness]?.[level] ?? {});
  const save = () => run("Save model tiers", () => api("/settings/model-tiers",
    { table: Object.fromEntries(SHOWN.filter(h => view.support[h]?.model || view.support[h]?.efforts.length).map(h => [h, draft[h]])) }, "PUT"), load);
  const reset = () => run("Reset model tiers", () => api("/settings/model-tiers", { table: null }, "PUT"), load);
  return (
    <Page title="Model tiers" subtitle="Each step is rated low, medium or high when it is planned. The rating picks the model and effort its agent runs with. Empty means the agent's own default. A step that fails its checks is retried once a tier higher before another agent is tried.">
      <Card pad={false}>
        <div className="tbl-wrap"><table className="tbl tier-table">
          <thead><tr><th>Agent</th>{LEVELS.map(level => <th key={level}>{level[0].toUpperCase() + level.slice(1)}</th>)}</tr></thead>
          <tbody>{SHOWN.map(harness => {
            const support = view.support[harness] ?? { model: false, efforts: [] };
            const usable = support.model || support.efforts.length > 0;
            return <tr key={harness}>
              <td><b>{NAMES[harness] ?? harness}</b>{!usable && <div className="dim">Takes no model setting; always runs on its own default.</div>}</td>
              {LEVELS.map(level => <td key={level}>{usable ? <div className="col" style={{ gap: 6 }}>
                {support.model && <input aria-label={`${NAMES[harness]} ${level} model`} placeholder="default model" value={draft[harness]?.[level]?.model ?? ""}
                  onChange={e => set(harness, level, "model", e.target.value.trim())} />}
                <select aria-label={`${NAMES[harness]} ${level} effort`} value={draft[harness]?.[level]?.effort ?? ""} onChange={e => set(harness, level, "effort", e.target.value)}>
                  <option value="">default effort</option>{support.efforts.map(effort => <option key={effort}>{effort}</option>)}
                </select>
                {differsFromDefault(harness, level) && <span className="dim">changed from the default</span>}
              </div> : <span className="dim">—</span>}</td>)}
            </tr>;
          })}</tbody>
        </table></div>
      </Card>
      <div className="row gap" style={{ marginTop: 14 }}>
        <Btn kind="primary" disabled={!changed} busy={busy === "Save model tiers"} onClick={save}>Save</Btn>
        <Btn kind="ghost" disabled={!changed} onClick={() => setDraft(structuredClone(view.effective))}>Undo changes</Btn>
        <Btn kind="ghost" disabled={!Object.keys(view.stored).length} busy={busy === "Reset model tiers"} onClick={reset}>Reset to defaults</Btn>
      </div>
      <p className="dim" style={{ marginTop: 12 }}>A model name is passed to the agent as it is written (for example an alias such as <span className="mono">sonnet</span>). Steps already running keep the tier they started with.</p>
    </Page>
  );
}
