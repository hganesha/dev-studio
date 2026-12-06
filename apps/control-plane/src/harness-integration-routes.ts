import type { FastifyInstance, FastifyReply } from "fastify";
import type { Platform } from "./platform.ts";
import { integrationLabels, type HarnessId, type HarnessSettings, type SteeringMode } from "../../../packages/contracts/index.ts";
import { ACP_VERIFIED_HARNESSES, HARNESS_IDS, integrationsOf, preflightChoice, steeringModes, validateHarnessIntegrations } from "./harness-integrations.ts";

/**
 * Wave 2, track B3: what Settings → Agents needs to choose each harness's integration and protocol (the runners' probes,
 * the ACP verified list, a preflight for a choice before anyone runs a task), and steering with an explicit choice.
 * The choice itself is the scoped setting `harnessIntegrations`, written through /api/scopes/:scope/:id/settings.
 */
export function registerHarnessIntegrationRoutes(app: FastifyInstance, p: Platform) {
  const wrap = (fn: (req: any) => any) => async (req: any, reply: FastifyReply) => {
    try { return await fn(req); } catch (e: any) { return reply.code(400).send({ error: e?.message ?? String(e) }); }
  };
  /** Live runners only: a declared pool member or an offline runner has no probe to show. */
  const runners = async () => {
    if (!p.local.integrationProbes) await p.harnessAvailability();
    return p.runnerInventory().filter(r => !r.declaredOnly && r.status !== "offline");
  };

  app.get("/api/harness-integrations", wrap(async () => {
    const live = await runners();
    return {
      acpVerified: ACP_VERIFIED_HARNESSES,
      harnesses: HARNESS_IDS.map(id => ({ id, seed: p.registry.get("harness." + id)?.spec.harnessSettings ?? null,
        integrations: integrationsOf(id).map(integration => ({ id: integration, label: integrationLabels[integration] })) })),
      runners: live.map(r => ({ runnerId: r.runnerId, status: r.status, probes: r.integrationProbes ?? {} })),
    };
  }));

  /** `?harness=&integration=&protocol=`: what that choice resolves to on each live runner, or why it cannot run. */
  app.get("/api/harness-integrations/preflight", wrap(async (req) => {
    const { harness, integration, protocol } = (req.query ?? {}) as Record<string, string | undefined>;
    const entry = validateHarnessIntegrations({ [String(harness)]: {
      ...(integration && { integration }), ...(protocol && { protocol }) } })[harness as HarnessId] ?? {};
    const seed = p.registry.get("harness." + harness)?.spec.harnessSettings;
    const settings = { integration: "auto", protocol: "cli", ...seed, ...entry } as HarnessSettings;
    const results = preflightChoice(harness as HarnessId, settings, await runners());
    return { harness, settings, results, ready: results.some(r => r.available) };
  }));
}

/**
 * POST /api/executions/:id/steer with `{ instruction, mode? }`. A mode the attempt's integration does not support is refused
 * with the ones it does; with no mode the first supported one is used (`interrupt: true` still asks for an interruption).
 */
export async function steerExecution(p: Platform, executionId: string, body: { instruction?: unknown; mode?: unknown; interrupt?: unknown }, by?: string) {
  const ex = p.store.state.executions[executionId];
  if (!ex) throw new Error("unknown execution");
  const modes = steeringModes(ex);
  const requested = body?.mode ?? (body?.interrupt === true ? "interrupt" : undefined);
  if (requested !== undefined && !modes.includes(requested as SteeringMode)) {
    throw new Error(modes.length ? `This attempt's integration (${ex.integration?.id ?? ex.harness}) supports ${modes.join(", ")}, not ${String(requested)}`
      : "execution does not accept steering in its current state");
  }
  const mode = (requested as SteeringMode | undefined) ?? modes[0];
  return p.engine.steer(executionId, body?.instruction as string, by, mode === "interrupt", mode);
}
