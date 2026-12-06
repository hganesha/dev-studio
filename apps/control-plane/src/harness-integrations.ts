import {
  integrationLabels,
  type EffectiveSetting, type ExecutionAttempt, type HarnessId, type HarnessIntegrationId, type HarnessIntegrationSettings, type HarnessSettings,
  type RunnerRegistration, type SettingLock, type SettingScope, type SteeringMode,
} from "../../../packages/contracts/index.ts";
import { integrationChoice } from "../../../adapters/harness-common/registry.ts";

/**
 * Wave 2, track B3: each harness's integration and protocol as a scoped setting (`harnessIntegrations`), and the steering
 * choices an attempt's integration supports. docs/workchunk-w2b-connections-and-ci.md "B3", docs/acp-plan.md §§4.2, 4.6.
 */

export const HARNESS_IDS: readonly HarnessId[] = ["codex", "claude", "opencode", "pi", "fixture"];
/**
 * Harnesses whose ACP integration passed the parity check, so `protocol: "acp"` or `"auto"` may use it.
 * TODO(wave2-merge): read chunk A's exported ACP verified list from adapters/harness-common/registry.ts instead.
 */
export const ACP_VERIFIED_HARNESSES: readonly HarnessId[] = ["fixture"];
const PROTOCOLS = ["cli", "acp", "auto"] as const;

/** The integrations that belong to a harness, in the order the shipped labels list them. */
export const integrationsOf = (harness: HarnessId) =>
  (Object.keys(integrationLabels) as HarnessIntegrationId[]).filter(id => id.startsWith(harness + "."));

/** Checks a scope's value: known harnesses, each harness's own integration IDs, and a known protocol. */
export function validateHarnessIntegrations(raw: unknown): HarnessIntegrationSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("harnessIntegrations maps an agent to its integration and protocol");
  const out: HarnessIntegrationSettings = {};
  for (const [harness, entry] of Object.entries(raw)) {
    if (!HARNESS_IDS.includes(harness as HarnessId)) throw new Error(`unknown agent ${harness}; agents are ${HARNESS_IDS.join(", ")}`);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${harness} needs an integration or a protocol`);
    const extra = Object.keys(entry).filter(k => k !== "integration" && k !== "protocol");
    if (extra.length) throw new Error(`${harness} takes only integration and protocol, not ${extra.join(", ")}`);
    const { integration, protocol } = entry as { integration?: unknown; protocol?: unknown };
    if (integration === undefined && protocol === undefined) throw new Error(`${harness} needs an integration or a protocol`);
    const id = harness as HarnessId;
    if (integration !== undefined && integration !== "auto" && !integrationsOf(id).includes(integration as HarnessIntegrationId)) {
      throw new Error(`${String(integration)} is not an integration of ${harness}; choose auto or one of ${integrationsOf(id).join(", ")}`);
    }
    if (protocol !== undefined && !PROTOCOLS.includes(protocol as typeof PROTOCOLS[number])) throw new Error(`the protocol for ${harness} is cli, acp or auto`);
    out[id] = { ...(integration !== undefined && { integration: integration as "auto" | HarnessIntegrationId }),
      ...(protocol !== undefined && { protocol: protocol as typeof PROTOCOLS[number] }) };
  }
  return out;
}

interface ScopeLayer { scope: SettingScope; id: string; revision: string; defaults: { harnessIntegrations?: HarnessIntegrationSettings } }
export type HarnessIntegrationsSetting = EffectiveSetting<HarnessIntegrationSettings> & {
  /** for each harness, the scope that named it */
  sources: Partial<Record<HarnessId, { source: SettingScope; sourceId?: string }>>;
};

/** Each harness takes the entry of the most specific layer that names it; the YAML seed is the last layer. */
function merge(layers: ScopeLayer[], seed: HarnessIntegrationSettings) {
  const value: HarnessIntegrationSettings = {};
  const sources: HarnessIntegrationsSetting["sources"] = {};
  for (const harness of HARNESS_IDS) {
    const layer = layers.find(l => l.scope !== "seed" && l.defaults.harnessIntegrations?.[harness]);
    const entry = layer ? layer.defaults.harnessIntegrations![harness] : seed[harness];
    if (!entry) continue;
    value[harness] = { ...entry };
    sources[harness] = layer ? { source: layer.scope, sourceId: layer.id } : { source: "seed" };
  }
  return { value, sources };
}

/**
 * The effective `harnessIntegrations` for a list of usable layers (most specific first, already cut at the broadest lock).
 * `source` is the most specific layer that names any harness; `sources` says which layer named each one.
 */
export function resolveHarnessIntegrations(usable: ScopeLayer[], lock: (SettingLock & { scope: SettingScope; scopeId: string }) | undefined,
    seed: HarnessIntegrationSettings): HarnessIntegrationsSetting {
  const named = (l: ScopeLayer) => l.scope !== "seed" && !!l.defaults.harnessIntegrations && Object.keys(l.defaults.harnessIntegrations).length > 0;
  const top = usable.find(named);
  const { value, sources } = merge(usable, seed);
  const below = top ? merge(usable.filter(l => l !== top), seed) : undefined;
  const next = top ? usable.filter(l => l !== top).find(named) : undefined;
  return { key: "harnessIntegrations", value, sources, source: top?.scope ?? "seed", ...(top && { sourceId: top.id }),
    revision: top?.revision ?? "seed", ...(lock && { lock }),
    ...(below && { inherited: { value: below.value, source: next?.scope ?? "seed", ...(next && { sourceId: next.id }) } }) };
}

/** The settings `selectIntegration` receives for one harness: the chosen entry over the YAML seed's fields. */
export function harnessSettingsOf(setting: HarnessIntegrationsSetting, harness: HarnessId, seed: HarnessIntegrationSettings) {
  const base = seed[harness];
  const chosen = setting.value[harness];
  if (!base && !chosen) return undefined;
  const settings = { integration: "auto", protocol: "cli", ...base, ...chosen } as HarnessSettings;
  return { settings, ...(setting.sources[harness] ?? { source: "seed" as const }) };
}

/** `probed: false`: the runner has reported no integration probes at all (it is checked when a step is placed on it). */
export type IntegrationPreflight = { runnerId: string; available: boolean; probed: boolean; integration?: HarnessIntegrationId; reason: string; probedAt?: string };
/**
 * What a choice would do on each runner before anyone runs a task: the integration it resolves to and whether that runner
 * probed it, or why the choice cannot run (an unverified ACP harness, an integration with no Studio adapter). Uses the
 * same `integrationChoice` the engine uses at dispatch, without operator environment overrides.
 */
export function preflightChoice(harness: HarnessId, settings: HarnessSettings, runners: RunnerRegistration[]): IntegrationPreflight[] {
  // TODO(wave2-merge): chunk A's verified list may admit more harnesses than registry.ts's fixture-only check does today.
  if (settings.protocol === "acp" && settings.integration === "auto" && !ACP_VERIFIED_HARNESSES.includes(harness)) {
    return runners.map(r => ({ runnerId: r.runnerId, available: false, probed: true, reason: `ACP is not verified for ${harness} yet. Choose CLI or Automatic.` }));
  }
  return runners.map(runner => {
    const probes = runner.integrationProbes ?? {};
    if (!Object.keys(probes).length) {
      return { runnerId: runner.runnerId, available: false, probed: false, reason: "No integration report from this runner yet" };
    }
    try {
      const { integration, available } = integrationChoice(harness, settings, probes, {});
      const probe = probes[integration.id];
      const planned = integrationLabels[integration.id].includes("(planned)");
      const reason = available ? `Uses ${integration.id}${probe?.version ? ` ${probe.version}` : ""}` :
        planned ? `${integration.id} is planned and has no Studio adapter yet` :
        probe ? `${integration.id} is not available here: ${integration.reason}` : `${integration.id} was not probed on this runner`;
      return { runnerId: runner.runnerId, available, probed: true, integration: integration.id, reason, ...(probe?.at && { probedAt: probe.at }) };
    } catch (error) {
      return { runnerId: runner.runnerId, available: false, probed: true, reason: error instanceof Error ? error.message : String(error) };
    }
  });
}

/**
 * The steering choices an attempt's integration supports right now (docs/acp-plan.md §4.6). Adapters report only
 * `supports.steer`, so the choices are derived from the integration the attempt negotiated:
 *   ACP: the next turn of the same session, or interrupt the open turn and steer (ACP v1 cannot add to an open turn);
 *   Codex App Server: join the open turn (`turn/steer`); the fixture's stdio RPC: delivered to the running agent;
 *   other headless CLIs, and any attempt that is not running: the next attempt's brief.
 */
export function steeringModes(ex: Pick<ExecutionAttempt, "state" | "harness" | "integration">): SteeringMode[] {
  if (ex.state === "Failed" || ex.state === "Interrupted") return ["next-attempt"];
  if (ex.state !== "Running") return [];
  const id = ex.integration?.id ?? (ex.harness === "fixture" ? "fixture.cli" : undefined);
  if (id?.endsWith(".acp")) return ["next-turn", "interrupt"];
  if (id === "codex.app-server" || id === "fixture.cli") return ["now"];
  return ["next-attempt"];
}
