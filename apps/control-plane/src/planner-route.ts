import type { ModelConnection, PlannerRoute, PlanPlannerRoute, SettingScope } from "../../../packages/contracts/index.ts";
import type { OperationalStore } from "../../../packages/persistence/store.ts";
import type { EventLedger } from "../../../packages/evidence-ledger/ledger.ts";
import type { SecretStore } from "../../../packages/persistence/secrets.ts";
import { PlanRouteError, type PlanProposal, type PlanProposer, type PlanProposerInput } from "../../../packages/planning-engine/plan-proposer.ts";
import { apiPlanProposer, plannerApiLabel, redactPlanningText } from "../../../packages/planning-engine/api-plan-proposer.ts";
import { parseProposalText, validateProposal } from "../../../packages/planning-engine/plan-validation.ts";
import { PLANNING_SAMPLES } from "../../../packages/prompts/samples.ts";
import { renderPlanningPrompt } from "../../../packages/prompts/index.ts";
import { ScopeError, type ScopeService, type ScopeTarget } from "./scope.ts";
import { MODEL_KEY, PROVIDERS } from "./model-connections.ts";

/**
 * wave3-B3: planner routes (docs/runtime-expansion-plan.md Phase 3). A project's plans come from an installed harness, as
 * before, or from a model connection's Responses or Messages API with no tools. The scoped setting `plannerRoute` picks the
 * route per task (task → repository → project → workspace → installation → seed); `DEVSTUDIO_PLANNER_HARNESS` stays an
 * operator override over all of it.
 *
 * An API route is checked before any request: the connection exists in the task's Studio workspace, is active, has a key,
 * and its last probe listed the model. The key is read here, at the moment of the request, handed to the proposer in memory
 * and sent only to the connection's origin; it is never stored, emitted, rendered or returned.
 */

const keyScope = (id: string) => ({ kind: "connection" as const, id });
/** Studio's model test timeout: small, as the request is. */
const TEST_TIMEOUT_MS = 60_000;

/** What a planner route sends, in words, for the notice shown before planning and on Settings. */
export const API_PLANNING_SENDS = [
  "The task's title and request text",
  "The kind of work and its check command",
  "Up to 300 file paths per repository at the pinned snapshot (150 each when there are several). No file contents",
  "The versioned planning prompt's rules and reply format",
];

export function createPlannerRouteService(d: { store: OperationalStore; ledger: EventLedger; secrets: SecretStore; scope: ScopeService;
  /** the harness proposer: installed CLIs by default, a fake in tests */ harness: PlanProposer;
  /** the provider APIs; tests pass a fetcher that reaches local synthetic servers (no live provider calls) */ fetcher?: typeof fetch }) {
  const S = () => d.store.state;
  const operator = () => process.env.DEVSTUDIO_PLANNER_HARNESS?.trim() || undefined;
  /** Every value Studio holds as a secret, and anything shaped like a credential, out of planner text. */
  const redact = (text: string) => redactPlanningText(text, d.secrets.values());
  const originOf = (c: ModelConnection) => c.baseUrl ?? PROVIDERS[c.provider].baseUrl;

  /** Whether an API route can be used now, before any request. `blocked` says why not, in words a person can act on. */
  function check(route: Extract<PlannerRoute, { kind: "api" }>, studioWorkspaceId: string): { connection: ModelConnection; blocked?: string } | { connection?: undefined; blocked: string } {
    const bound = S().modelConnections[route.connectionId];
    if (!bound) return { blocked: `the planning connection ${route.connectionId} no longer exists; choose another planning route` };
    if (bound.studioWorkspaceId !== studioWorkspaceId) return { connection: bound, blocked: `the planning connection ${bound.name} belongs to another Studio workspace than this task` };
    if (bound.state === "revoked") {
      return { connection: bound, blocked: `the planning connection ${bound.name} was revoked${bound.revokedBy ? ` by ${bound.revokedBy}` : ""}${bound.revokedAt ? ` on ${bound.revokedAt.slice(0, 10)}` : ""}; choose another planning route` };
    }
    if (!d.secrets.has(keyScope(bound.id), MODEL_KEY)) return { connection: bound, blocked: `the planning connection ${bound.name} has no key; replace its key in Settings → Connections` };
    if (!bound.probe?.ok) return { connection: bound, blocked: `the planning connection ${bound.name} has not passed a test, so Studio does not know which models it can use; test it in Settings → Connections` };
    if (!bound.probe.models.includes(route.model)) {
      return { connection: bound, blocked: `${bound.name}'s last test did not list the model ${route.model}; choose one it lists, or test the connection again` };
    }
    return { connection: bound };
  }

  const effective = (target: ScopeTarget) => d.scope.value(target, "plannerRoute") as { value: PlannerRoute | null; source: SettingScope };
  const workspaceOf = (target: ScopeTarget) => "initiativeId" in target ? d.scope.workspaceOfTask(S().initiatives[target.initiativeId] ?? {})
    : "projectId" in target ? d.scope.project(target.projectId).studioWorkspaceId : target.studioWorkspaceId;

  /**
   * What planning for a task or a project would do now, for the notice before planning and for Settings: the route, where
   * the snapshot would go, what is sent, and whatever blocks it. Never the key.
   */
  function describe(target: ScopeTarget) {
    const pinned = operator();
    const { value: route, source } = effective(target);
    if (pinned) return { kind: "harness" as const, source: "operator" as const, harness: pinned === "off" ? undefined : pinned, off: pinned === "off",
      detail: pinned === "off" ? "Model planning is turned off on this server (DEVSTUDIO_PLANNER_HARNESS=off)." : `This server pins planning to ${pinned} (DEVSTUDIO_PLANNER_HARNESS).`,
      ...(route?.kind === "api" && { overridden: route }) };
    if (!route || route.kind === "harness") {
      return { kind: "harness" as const, source, ...(route?.harness && { harness: route.harness }),
        detail: route?.harness ? `${route.harness} plans over a read-only export of the snapshot on this machine.` : "An installed agent (Pi, Claude or Codex) plans over a read-only export of the snapshot on this machine." };
    }
    const checked = check(route, workspaceOf(target));
    const bound = checked.connection;
    return { kind: "api" as const, source, model: route.model, allowHarnessFallback: !!route.allowHarnessFallback,
      ...(bound && { connection: { id: bound.id, name: bound.name, provider: bound.provider, providerLabel: PROVIDERS[bound.provider].label, origin: originOf(bound), api: plannerApiLabel(bound.provider) } }),
      ...(checked.blocked && { blocked: checked.blocked }),
      sends: API_PLANNING_SENDS,
      withheld: ["The model gets no tools: it cannot read files, run commands or reach anything else",
        "Every secret Studio holds, and anything shaped like a credential, is replaced with [secret] before sending",
        "The connection's key goes only to this origin, in the request's auth header, from this server"],
      detail: bound ? `${bound.name} (${plannerApiLabel(bound.provider)} at ${originOf(bound)}) plans with ${route.model}.` : `The planning connection ${route.connectionId} no longer exists.` };
  }

  const event = (initiativeId: string, payload: Record<string, unknown>) =>
    d.ledger.emitEvent({ eventType: "planning.route.used", initiativeId, payload });

  /** One API request with the connection's key, read now. */
  async function callApi(bound: ModelConnection, model: string, input: Pick<PlanProposerInput, "prompt" | "timeoutMs">) {
    const key = d.secrets.read(keyScope(bound.id), MODEL_KEY);
    if (!key) throw new Error(`the planning connection ${bound.name} has no key; replace its key in Settings → Connections`);
    const proposer = apiPlanProposer({ provider: bound.provider, origin: originOf(bound), model, key, fetcher: d.fetcher, known: d.secrets.values() });
    return proposer.propose(input);
  }

  /** The proposer the model supervisor uses: it routes each task by its effective `plannerRoute`. */
  const proposer: PlanProposer = {
    async propose(input: PlanProposerInput): Promise<PlanProposal> {
      const pinned = operator();
      const harnessRoute = (source: PlanPlannerRoute["source"], extra: Partial<PlanPlannerRoute> = {}, harnesses = input.harnesses, timeoutMs = input.timeoutMs) =>
        d.harness.propose({ ...input, harnesses, timeoutMs }).then(p => ({ ...p, route: { kind: "harness" as const, source, harness: p.via, ...extra } }),
          (e: unknown) => { throw new PlanRouteError(redact(e instanceof Error ? e.message : String(e)), { kind: "harness", source, ...extra }); });
      if (pinned) return harnessRoute("operator");
      const stored = S().initiatives[input.initiative.id];
      if (!stored) return d.harness.propose(input); // not a stored task (a caller planning outside Studio's records): as before routes
      const { value: route, source } = effective({ initiativeId: stored.id });
      if (!route || route.kind === "harness") {
        const harnesses = route?.harness ? input.harnesses.filter(h => h === route.harness) : input.harnesses;
        if (route?.harness && !harnesses.length) {
          throw new PlanRouteError(`the planning harness ${route.harness} chosen by the ${source} is not installed and signed in`, { kind: "harness", source, harness: route.harness });
        }
        return harnessRoute(source, {}, harnesses);
      }

      const started = Date.now();
      const checked = check(route, d.scope.workspaceOfTask(stored));
      const bound = checked.connection;
      const attempted: PlanPlannerRoute = { kind: "api", source, connectionId: route.connectionId, model: route.model,
        ...(bound && { provider: bound.provider, origin: originOf(bound) }) };
      let failure: string;
      if (checked.blocked || !bound) {
        failure = checked.blocked ?? "the planning connection is unavailable";
        event(stored.id, { ...attempted, ok: false, sent: false, reason: failure });
      } else {
        // with a fallback, the API gets half the time so the harness has the rest; without one, it stops just before the planner's own limit
        const budget = route.allowHarnessFallback ? Math.max(1000, Math.floor(input.timeoutMs / 2)) : Math.max(1000, input.timeoutMs - 2000);
        try {
          const proposal = await callApi(bound, route.model, { prompt: input.prompt, timeoutMs: budget });
          event(stored.id, { ...attempted, ok: true, sent: true, durationMs: Date.now() - started, ...(proposal.reportedModel && { reportedModel: proposal.reportedModel }) });
          return { ...proposal, route: { ...attempted, ...(proposal.reportedModel && { reportedModel: proposal.reportedModel }) } };
        } catch (e) {
          failure = redact(e instanceof Error ? e.message : String(e));
          event(stored.id, { ...attempted, ok: false, sent: true, durationMs: Date.now() - started, reason: failure });
        }
      }
      if (!route.allowHarnessFallback) throw new PlanRouteError(failure, { ...attempted, fallbackReason: failure });
      const remaining = Math.max(1000, input.timeoutMs - (Date.now() - started) - 1000);
      const fell = { connectionId: route.connectionId, model: route.model, ...(bound && { provider: bound.provider, origin: originOf(bound) }), fallbackReason: failure };
      return harnessRoute(source, fell, input.harnesses, remaining).catch((e: unknown) => {
        throw new PlanRouteError(`${failure}; the installed-agent fallback failed too: ${e instanceof Error ? e.message : String(e)}`, { kind: "harness", source, ...fell });
      });
    },
  };

  /**
   * Settings → "Test planning": one small planning request to a connection and model, made from Studio's built-in sample
   * request (no project data), and the reply checked by plan validation. Recorded as an event without the reply.
   */
  async function test(connectionId: string, raw: unknown, by: string) {
    const bound = S().modelConnections[connectionId];
    if (!bound) throw new ScopeError(`unknown model connection ${connectionId}`, 404);
    const model = typeof raw === "string" ? raw.trim() : "";
    if (!model || model.length > 200 || /\s/.test(model)) throw new ScopeError("Choose the model to test planning with", 400);
    const checked = check({ kind: "api", connectionId, model }, bound.studioWorkspaceId);
    const started = Date.now();
    const sample = PLANNING_SAMPLES.single;
    const base = { connectionId, model, origin: originOf(bound), api: plannerApiLabel(bound.provider) };
    const finish = (result: { ok: boolean; detail: string; sent: boolean; reportedModel?: string; packages?: number }) => {
      const out = { ...base, ...result, durationMs: Date.now() - started, at: new Date().toISOString() };
      d.ledger.emitEvent({ eventType: "planning.route.tested", initiativeId: "-", actor: { type: "human", identity: by },
        payload: { scope: "workspace", id: bound.studioWorkspaceId, connectionId, model, ok: out.ok, sent: out.sent, ...(out.reportedModel && { reportedModel: out.reportedModel }) } });
      return out;
    };
    if (checked.blocked) return finish({ ok: false, sent: false, detail: checked.blocked.replace(/^the /, "The ") + "." });
    try {
      const proposal = await callApi(bound, model, { prompt: renderPlanningPrompt(sample), timeoutMs: TEST_TIMEOUT_MS });
      const verdict = validateProposal(parseProposalText(String(proposal.raw)), { paths: sample.paths ?? [] });
      return finish({ ok: verdict.ok, sent: true, ...(proposal.reportedModel && { reportedModel: proposal.reportedModel }),
        ...(verdict.ok ? { packages: verdict.proposal.packages.length, detail: `${model} answered with a valid ${verdict.proposal.packages.length}-step plan for Studio's sample request.` }
          : { detail: `${model} answered, but plan validation refused the reply: ${verdict.reason}.` }) });
    } catch (e) {
      return finish({ ok: false, sent: true, detail: redact(e instanceof Error ? e.message : String(e)).replace(/^./, c => c.toUpperCase()) + "." });
    }
  }

  return { proposer, describe, check, test, redact };
}

export type PlannerRouteService = ReturnType<typeof createPlannerRouteService>;
