import type { ModelTierTable, RunEnvironment } from "../contracts/index.ts";
import { validateTierLayer } from "../planning-engine/model-tiers.ts";

/** The runtimes a named environment can stand for. `remote` is any step a runner daemon runs. */
export const ENVIRONMENT_RUNTIMES = ["native", "docker", "remote"] as const;
const ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const POOL = /^[a-zA-Z0-9_.-]{1,128}$/;

/**
 * The environment a step landed in: the one for its runtime and its runner's pool, else the one for its runtime alone.
 * There is at most one of each, because (runtime, pool) is unique among environments.
 */
export function environmentFor(environments: RunEnvironment[], runtime: string, pool?: string): RunEnvironment | undefined {
  return environments.find(e => e.runtime === runtime && e.pool && e.pool === pool) ?? environments.find(e => e.runtime === runtime && !e.pool);
}

/** Checks a new or changed environment against the others. Throws in plain words. */
export function checkEnvironment(input: { id?: unknown; name?: unknown; runtime?: unknown; pool?: unknown; modelTiers?: unknown },
  others: RunEnvironment[]): { id: string; name: string; runtime: RunEnvironment["runtime"]; pool?: string; modelTiers?: ModelTierTable } {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!ID.test(id)) throw new Error("Give the environment a short id: lowercase letters, digits and dashes");
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 80) throw new Error("Give the environment a name of up to 80 characters");
  if (!(ENVIRONMENT_RUNTIMES as readonly unknown[]).includes(input.runtime)) throw new Error(`The runtime must be one of ${ENVIRONMENT_RUNTIMES.join(", ")}`);
  const runtime = input.runtime as RunEnvironment["runtime"];
  const pool = typeof input.pool === "string" && input.pool.trim() ? input.pool.trim() : undefined;
  if (input.pool !== undefined && input.pool !== null && input.pool !== "" && (typeof input.pool !== "string" || !POOL.test(pool ?? ""))) throw new Error("The runner pool must be a pool name");
  const clash = others.find(e => e.id !== id && e.runtime === runtime && (e.pool ?? "") === (pool ?? ""));
  if (clash) throw new Error(`${clash.name} already covers ${runtime}${pool ? ` in pool ${pool}` : ""}`);
  const modelTiers = input.modelTiers === undefined || input.modelTiers === null ? undefined : validateTierLayer(input.modelTiers);
  return { id, name, runtime, ...(pool && { pool }), ...(modelTiers && Object.keys(modelTiers).length && { modelTiers }) };
}
