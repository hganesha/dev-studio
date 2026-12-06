import { COMPLEXITY_LEVELS, type ComplexityLevel, type HarnessId, type ModelTierChoice, type ModelTierSource, type ModelTierTable, type PackageComplexity } from "../contracts/index.ts";

/**
 * Model tiers: a work package's complexity (low, medium, high) picks the model and effort its agent runs with, per harness.
 *
 * DEFAULT_MODEL_TIERS is the one table to tune once live runs show what each tier needs. An empty field means "the CLI's own
 * default", so medium passes nothing and behaves exactly as runs did before tiers existed. Settings stores a person's
 * changes on the server; they are merged over this table field by field.
 */
export const DEFAULT_MODEL_TIERS: Record<HarnessId, Record<ComplexityLevel, ModelTierChoice>> = {
  claude:   { low: { model: "haiku", effort: "low" }, medium: {}, high: { model: "opus", effort: "high" } },
  codex:    { low: { effort: "low" },                 medium: {}, high: { effort: "high" } },
  pi:       { low: { effort: "low" },                 medium: {}, high: { effort: "high" } },
  opencode: { low: {},                                medium: {}, high: {} },
  // the conformance fixture makes no model calls; it records what it was given so tests can see the tier reach the command line
  fixture:  { low: { model: "fixture-small", effort: "low" }, medium: { model: "fixture-medium", effort: "medium" }, high: { model: "fixture-large", effort: "high" } },
};

/**
 * What each harness's command line accepts, checked against `--help`: `claude --model --effort`, `pi --model --thinking`,
 * `codex exec --model -c model_reasoning_effort=…` (and the same config keys for `codex app-server`). OpenCode accepts a provider/model on its CLI and through the ACP launch configuration.
 */
export const TIER_SUPPORT: Record<HarnessId, { model: boolean; efforts: readonly string[] }> = {
  claude: { model: true, efforts: ["low", "medium", "high", "xhigh", "max"] },
  pi: { model: true, efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
  codex: { model: true, efforts: ["minimal", "low", "medium", "high", "xhigh"] },
  opencode: { model: true, efforts: [] },
  fixture: { model: true, efforts: ["low", "medium", "high"] },
};

/** The standard (heuristic) plan does not rate difficulty; every package starts here and a person may change it. */
export const DEFAULT_COMPLEXITY: PackageComplexity = { level: "medium", reason: "Not rated: the standard plan treats every step as medium.", source: "default" };

export const isComplexity = (value: unknown): value is ComplexityLevel => (COMPLEXITY_LEVELS as readonly unknown[]).includes(value);

/** One tier up, or undefined at the top. */
export const tierAbove = (level: ComplexityLevel): ComplexityLevel | undefined => COMPLEXITY_LEVELS[COMPLEXITY_LEVELS.indexOf(level) + 1];

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,119}$/;

/**
 * Checks a tier table from Settings. Only known harnesses, tiers and fields; a model is a plain name (it lands on a command
 * line); an effort must be one the harness accepts. Empty strings mean "use the default" and are dropped.
 */
export function validateTierTable(raw: unknown): ModelTierTable {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("The model tier table must be an object of harnesses");
  const out: ModelTierTable = {};
  for (const [harness, tiers] of Object.entries(raw as Record<string, unknown>)) {
    const support = TIER_SUPPORT[harness as HarnessId];
    if (!support) throw new Error(`Unknown harness in the model tier table: ${harness}`);
    if (!tiers || typeof tiers !== "object" || Array.isArray(tiers)) throw new Error(`${harness}: give low, medium and high`);
    const row: Partial<Record<ComplexityLevel, ModelTierChoice>> = {};
    for (const [level, choice] of Object.entries(tiers as Record<string, unknown>)) {
      if (!isComplexity(level)) throw new Error(`${harness}: unknown tier ${level} (use low, medium or high)`);
      if (!choice || typeof choice !== "object" || Array.isArray(choice)) throw new Error(`${harness} ${level}: give a model and an effort`);
      const { model, effort, ...rest } = choice as Record<string, unknown>;
      if (Object.keys(rest).length) throw new Error(`${harness} ${level}: only model and effort can be set`);
      const picked: ModelTierChoice = {};
      if (model !== undefined && model !== null && model !== "") {
        if (typeof model !== "string" || !MODEL_NAME.test(model.trim())) throw new Error(`${harness} ${level}: "${String(model).slice(0, 40)}" is not a model name`);
        if (!support.model) throw new Error(`${harness} takes no model setting`);
        picked.model = model.trim();
      }
      if (effort !== undefined && effort !== null && effort !== "") {
        if (typeof effort !== "string" || !support.efforts.includes(effort)) {
          throw new Error(`${harness} ${level}: effort must be ${support.efforts.length ? `one of ${support.efforts.join(", ")}` : "empty (it takes no effort setting)"}`);
        }
        picked.effort = effort;
      }
      row[level] = picked;
    }
    out[harness as HarnessId] = row;
  }
  return out;
}

/**
 * Checks the tier defaults of a runner or an environment: the same rules as the Settings table, but a tier left empty means
 * "not set here" (the next layer decides) and is dropped, so only what the runner or environment really changes is stored.
 */
export function validateTierLayer(raw: unknown): ModelTierTable {
  const out: ModelTierTable = {};
  for (const [harness, row] of Object.entries(validateTierTable(raw ?? {})) as [HarnessId, Partial<Record<ComplexityLevel, ModelTierChoice>>][]) {
    const kept = Object.fromEntries(Object.entries(row).filter(([, choice]) => choice && (choice.model || choice.effort)));
    if (Object.keys(kept).length) out[harness] = kept;
  }
  return out;
}

/** The defaults with a stored table over them. A tier the stored table names replaces the default for that tier entirely. */
export function effectiveTierTable(stored?: ModelTierTable): Record<HarnessId, Record<ComplexityLevel, ModelTierChoice>> {
  const out = structuredClone(DEFAULT_MODEL_TIERS);
  for (const [harness, tiers] of Object.entries(stored ?? {}) as [HarnessId, Partial<Record<ComplexityLevel, ModelTierChoice>>][]) {
    if (!out[harness]) continue;
    for (const level of COMPLEXITY_LEVELS) if (tiers?.[level]) out[harness][level] = { ...tiers[level] };
  }
  return out;
}

/**
 * What one attempt passes to its harness. Values pinned on the plan's `spec.execution` win over the table. A harness that
 * cannot take a model or an effort gets neither, and `ignored` says so for the run record.
 */
export function resolveTier(table: Record<HarnessId, Record<ComplexityLevel, ModelTierChoice>>, harness: HarnessId, level: ComplexityLevel,
  pinned: ModelTierChoice = {}): ModelTierChoice & { ignored?: string } {
  const support = TIER_SUPPORT[harness] ?? { model: false, efforts: [] };
  const wanted = { ...table[harness]?.[level], ...Object.fromEntries(Object.entries(pinned).filter(([, v]) => v)) } as ModelTierChoice;
  const model = support.model ? wanted.model : undefined;
  const effort = wanted.effort && support.efforts.includes(wanted.effort) ? wanted.effort : undefined;
  const dropped = [wanted.model && !model ? `model ${wanted.model}` : "", wanted.effort && !effort ? `effort ${wanted.effort}` : ""].filter(Boolean);
  const ignored = !support.model && !support.efforts.length ? `${harness} takes no model or effort setting; it ran on its own default`
    : dropped.length ? `${harness} cannot take ${dropped.join(" or ")}; it used its own default` : undefined;
  return { ...(model && { model }), ...(effort && { effort }), ...(ignored && { ignored }) };
}

/**
 * wave2-B2: an execution profile's tier layer over a stored table. A tier the profile names replaces that tier for its
 * harness; everything else is the stored table. Callers pass no profile layer when a policy locks the model tiers.
 */
export function withProfileTiers(stored: ModelTierTable | undefined, profile: ModelTierTable | undefined): ModelTierTable | undefined {
  if (!profile || !Object.keys(profile).length) return stored;
  const out: ModelTierTable = structuredClone(stored ?? {});
  for (const [harness, row] of Object.entries(profile) as [HarnessId, Partial<Record<ComplexityLevel, ModelTierChoice>>][]) out[harness] = { ...out[harness], ...structuredClone(row) };
  return out;
}

/** Model-tier defaults carried by the runner or the environment a step landed on (remediation item 7.7). */
export interface TierLayer { source: "runner" | "environment"; id: string; table?: ModelTierTable }

/**
 * `resolveTier` with the place a step landed on taken into account. Precedence, most specific first:
 *   1. a model or effort pinned on the package (`spec.execution.model` / `effort`), source "package";
 *   2. the defaults of the runner it landed on, source "runner";
 *   3. the defaults of the environment it landed in (its runtime, optionally narrowed to a pool), source "environment";
 *   4. the tier table in Settings over the built-in defaults, source "table".
 * A layer applies to a harness and tier only if it names that tier for that harness; it then replaces the table's choice for
 * that tier entirely, as a stored Settings row does. The tier itself (low, medium, high) still comes from the package.
 */
export function resolveTierAt(stored: ModelTierTable | undefined, layers: TierLayer[], harness: HarnessId, level: ComplexityLevel,
  pinned: ModelTierChoice = {}): ModelTierChoice & { ignored?: string; source: ModelTierSource; sourceId?: string } {
  const table = effectiveTierTable(stored);
  const layer = layers.find(l => l.table?.[harness]?.[level]);
  if (layer) table[harness] = { ...table[harness], [level]: { ...layer.table![harness]![level] } };
  const choice = resolveTier(table, harness, level, pinned);
  const isPinned = Object.values(pinned).some(Boolean);
  return { ...choice, ...(isPinned ? { source: "package" as const } : layer ? { source: layer.source, sourceId: layer.id } : { source: "table" as const }) };
}

/**
 * The automatic retry after a failed attempt. A failed verification first retries once on the same harness one tier up;
 * only after that does a retry switch harness. A switch never carries the previous attempt's network consent: a non-default
 * network is dropped so the next attempt blocks with its normal remedy and a person confirms again for the new agent.
 */
export function retryDecision(i: {
  harness: HarnessId; chain: HarnessId[]; switchHarness: boolean; verificationFailed: boolean;
  tier: ComplexityLevel; escalatedBefore: boolean;
  network?: string; defaultNetwork: string; runnerId?: string; approvals?: string[];
}): { harness: HarnessId; tier: ComplexityLevel; escalated: boolean; network?: string; runnerId?: string; approvals?: string[]; note: string } {
  const up = tierAbove(i.tier);
  if (i.verificationFailed && !i.escalatedBefore && up) {
    return { harness: i.harness, tier: up, escalated: true, network: i.network, runnerId: i.runnerId, approvals: i.approvals,
      note: `retrying on ${i.harness} one tier up (${i.tier} → ${up})` };
  }
  const next = i.switchHarness ? i.chain[(i.chain.indexOf(i.harness) + 1) % i.chain.length] ?? i.harness : i.harness;
  const switched = next !== i.harness;
  const dropConsent = switched && !!i.network && i.network !== i.defaultNetwork;
  return { harness: next, tier: i.tier, escalated: false, network: dropConsent ? undefined : i.network, runnerId: i.runnerId, approvals: i.approvals,
    note: `retrying on ${next}${dropConsent ? "; network access needs your confirmation again for the new agent" : ""}` };
}
