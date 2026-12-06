import {
  DEFAULT_STUDIO_WORKSPACE_ID, integrationLabels, MODEL_PROVIDERS,
  type ExecutionProfile, type HarnessId, type HarnessIntegrationId, type ModelBrokerGrant, type ModelConnection, type ModelProvider, type ModelTierTable,
  type PlanExecutionProfile, type ReadinessResult,
} from "../../../packages/contracts/index.ts";
import type { OperationalStore } from "../../../packages/persistence/store.ts";
import type { EventLedger } from "../../../packages/evidence-ledger/ledger.ts";
import { checkSecretValue, scrubSecrets, type SecretStore } from "../../../packages/persistence/secrets.ts";
import { validateTierLayer } from "../../../packages/planning-engine/model-tiers.ts";
import { newId, nowIso } from "../../../packages/common/canonical.ts";
import { ScopeError, type ScopeService } from "./scope.ts";
import { MODEL_BROKER_INTEGRATIONS } from "../../../adapters/harness-common/credentials.ts"; // model-broker

/**
 * Model connections and execution profiles (wave2-B2; docs/runtime-expansion-plan.md "Configuration and persistence" and
 * Phase 2). A connection is a provider account of one Studio workspace: provider, optional base URL, and a key kept in the
 * secret store under the connection's ID. A profile names a harness, its integration, a connection and a tier table; the
 * scoped setting `executionProfile` picks one for a workspace, project, repository or task.
 *
 * A plan pins the profile it was made with (`ExecutionPlan.executionProfile`), so later edits apply to new plans only and an
 * approved plan's digest never moves. A task whose plan pins no profile runs exactly as before profiles existed.
 */

export const MODEL_KEY = "model-provider-key";
const HARNESSES: HarnessId[] = ["codex", "claude", "opencode", "pi", "fixture"];
/** The public API of each provider, and the harnesses that can talk to it. */
export const PROVIDERS: Record<ModelProvider, { label: string; baseUrl: string; harnesses: HarnessId[] }> = {
  anthropic: { label: "Anthropic", baseUrl: "https://api.anthropic.com", harnesses: ["claude", "opencode", "pi", "fixture"] },
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com", harnesses: ["codex", "opencode", "pi", "fixture"] },
};
/** The variables each harness reads its own key from on a runner (adapters/harness-common/credentials.ts), for preflight wording. */
const RUNNER_KEY: Partial<Record<HarnessId, string>> = { claude: "ANTHROPIC_API_KEY", codex: "OPENAI_API_KEY", opencode: "its provider key", pi: "its provider key" };
// the same rule the Docker model proxy applies to a destination (adapters/runtime-docker/model-proxy.mjs)
const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/;

const cleanName = (value: unknown, what: string) => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 80) throw new ScopeError(`${what} needs a name of 1 to 80 characters`, 400);
  return value.trim().replace(/\s+/g, " ");
};

/** An https address with no credentials, query or port of its own; returns it without a trailing slash, and its host. */
export function checkBaseUrl(raw: unknown): { baseUrl: string; host: string } {
  let url: URL;
  try { url = new URL(String(raw)); } catch { throw new ScopeError("The base URL is not an address, for example https://gateway.example.com/anthropic", 400); }
  if (url.protocol !== "https:") throw new ScopeError("The base URL must start with https://", 400);
  if (url.username || url.password) throw new ScopeError("Put the key in the key field, not in the base URL", 400);
  if (url.search || url.hash) throw new ScopeError("The base URL cannot carry a query or a fragment", 400);
  if (url.port && url.port !== "443") throw new ScopeError("The model proxy reaches providers on port 443 only", 400);
  const host = url.hostname.toLowerCase();
  if (!HOST.test(host) || host.includes("..")) throw new ScopeError("The base URL needs a public host name, not an IP address", 400);
  return { baseUrl: `https://${host}${url.pathname.replace(/\/+$/, "")}`, host };
}

export function createModelConnectionService(d: { store: OperationalStore; ledger: EventLedger; secrets: SecretStore; scope: ScopeService;
  /** the provider's API; tests pass a fixture fetcher (no live provider calls) */ fetcher?: typeof fetch }) {
  const S = () => d.store.state;
  const fetcher = d.fetcher ?? fetch;
  /** Records a change. `scope`/`id` name the Studio workspace, so only people who can see it see the event. Never a key. */
  const record = (eventType: string, by: string, payload: Record<string, unknown>) => {
    const studioWorkspaceId = payload.studioWorkspaceId ?? S().modelConnections[String(payload.connectionId)]?.studioWorkspaceId;
    d.ledger.emitEvent({ eventType, initiativeId: "-", actor: { type: "human", identity: by }, payload: { scope: "workspace", id: studioWorkspaceId, ...payload } });
  };
  const keyScope = (id: string) => ({ kind: "connection" as const, id });

  // ───────── connections ─────────
  function connection(id: string): ModelConnection {
    const found = S().modelConnections[id];
    if (!found) throw new ScopeError(`unknown model connection ${id}`, 404);
    return found;
  }
  /** What Settings shows: the record, whether its key is set (never the key), and the profiles that use it. */
  function view(c: ModelConnection) {
    const info = d.secrets.list(keyScope(c.id)).find(s => s.name === MODEL_KEY);
    return { ...c, key: { set: !!info, ...(info && { updatedAt: info.updatedAt, updatedBy: info.updatedBy }) },
      usedBy: Object.values(S().executionProfiles).filter(p => p.connectionId === c.id).map(p => ({ id: p.id, name: p.name })) };
  }
  const list = (studioWorkspaceId?: string) => Object.values(S().modelConnections)
    .filter(c => !studioWorkspaceId || c.studioWorkspaceId === studioWorkspaceId).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(view);
  const guard = (current: { revision: number }, revision: unknown, what: string) => {
    if (revision !== current.revision) throw new ScopeError(`This ${what} changed since you loaded it. Reload and compare before saving.`, 409, { code: "stale-revision", current });
  };
  const workspaceOf = (raw: unknown) => {
    const id = raw === undefined || raw === null || raw === "" ? DEFAULT_STUDIO_WORKSPACE_ID : String(raw);
    if (!S().studioWorkspaces[id]) throw new ScopeError(`unknown Studio workspace ${id}`, 404);
    return id;
  };

  /** Saves a connection and its key. Testing access is a separate action (`probe`), so saving never calls the provider. */
  function create(input: Record<string, unknown>, by: string) {
    const studioWorkspaceId = workspaceOf(input.studioWorkspaceId);
    const name = cleanName(input.name, "A model connection");
    if (!MODEL_PROVIDERS.includes(input.provider as ModelProvider)) throw new ScopeError(`provider is one of ${MODEL_PROVIDERS.join(", ")}`, 400);
    const provider = input.provider as ModelProvider;
    const base = input.baseUrl === undefined || input.baseUrl === null || input.baseUrl === "" ? undefined : checkBaseUrl(input.baseUrl);
    let key: string;
    try { key = checkSecretValue(input.key); } catch (e: any) { throw new ScopeError(e.message, 400); }
    if (list(studioWorkspaceId).some(c => c.state === "active" && c.name.toLowerCase() === name.toLowerCase())) throw new ScopeError(`a model connection named ${name} already exists`, 409);
    const at = nowIso();
    const created: ModelConnection = { id: newId("MC").toLowerCase(), studioWorkspaceId, name, provider, ...(base && { baseUrl: base.baseUrl }),
      hosts: [base?.host ?? new URL(PROVIDERS[provider].baseUrl).hostname], state: "active", revision: 1, createdAt: at, createdBy: by };
    d.secrets.set(keyScope(created.id), MODEL_KEY, key, by);
    d.store.mutate(s => { s.modelConnections[created.id] = created; });
    record("model.connection.created", by, { connectionId: created.id, studioWorkspaceId, provider, hosts: created.hosts });
    return view(created);
  }

  /** Replaces the key (rotation). The last probe no longer describes it, so it is cleared. */
  function replaceKey(id: string, input: Record<string, unknown>, by: string) {
    const current = connection(id);
    guard(current, input.revision, "model connection");
    if (current.state !== "active") throw new ScopeError("This connection was revoked. Add a new connection instead.", 409);
    let key: string;
    try { key = checkSecretValue(input.key); } catch (e: any) { throw new ScopeError(e.message, 400); }
    d.secrets.set(keyScope(id), MODEL_KEY, key, by);
    d.store.mutate(() => { delete current.probe; current.revision += 1; current.updatedAt = nowIso(); current.updatedBy = by; });
    record("model.connection.key_replaced", by, { connectionId: id, revision: current.revision });
    return view(current);
  }

  /**
   * Asks the provider which models the key can use (`GET <base>/v1/models`): one small, read-only call, made only when a
   * person asks. The key is sent in the provider's header and scrubbed from anything recorded.
   */
  async function probe(id: string, by: string) {
    const current = connection(id);
    if (current.state !== "active") throw new ScopeError("This connection was revoked, so there is nothing to test.", 409);
    const key = d.secrets.read(keyScope(id), MODEL_KEY);
    if (!key) throw new ScopeError("This connection has no key. Replace the key, then test again.", 409);
    const base = current.baseUrl ?? PROVIDERS[current.provider].baseUrl;
    const headers: Record<string, string> = current.provider === "anthropic"
      ? { "x-api-key": key, "anthropic-version": "2023-06-01", accept: "application/json" }
      : { authorization: `Bearer ${key}`, accept: "application/json" };
    let ok = false, models: string[] = [], detail: string;
    try {
      const response = await fetcher(`${base}/v1/models?limit=100`, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
      if (response.status === 401 || response.status === 403) detail = `${PROVIDERS[current.provider].label} did not accept this key (HTTP ${response.status}).`;
      else if (!response.ok) detail = `${PROVIDERS[current.provider].label} answered HTTP ${response.status}; try again later.`;
      else {
        const body = await response.json() as { data?: { id?: unknown }[] };
        models = (Array.isArray(body?.data) ? body.data : []).map(m => m?.id).filter((m): m is string => typeof m === "string" && m.length <= 200).sort().slice(0, 100);
        ok = true;
        detail = models.length ? `The key works. ${models.length} model${models.length === 1 ? "" : "s"} available.` : "The key works, but the provider listed no models.";
      }
    } catch (e: any) {
      detail = `Could not reach ${current.hosts[0]} (${e?.name === "TimeoutError" ? "no answer in 15 seconds" : e?.message ?? e}).`;
    }
    const result = { at: nowIso(), ok, models: models.map(m => scrubSecrets(m, [key])), detail: scrubSecrets(detail, [key]) };
    d.store.mutate(() => { current.probe = result; });
    record("model.connection.probed", by, { connectionId: id, ok, models: models.length });
    return view(current);
  }

  /** Removes the key and marks the connection revoked. Runs bound to it stop before their first turn, with this reason. */
  function revoke(id: string, input: Record<string, unknown>, by: string) {
    const current = connection(id);
    guard(current, input.revision, "model connection");
    if (current.state === "revoked") return view(current);
    d.secrets.remove(keyScope(id), MODEL_KEY);
    d.store.mutate(() => { current.state = "revoked"; current.revokedAt = nowIso(); current.revokedBy = by; current.revision += 1; });
    record("model.connection.revoked", by, { connectionId: id });
    return view(current);
  }

  // ───────── execution profiles ─────────
  function profile(id: string): ExecutionProfile {
    const found = S().executionProfiles[id];
    if (!found) throw new ScopeError(`unknown execution profile ${id}`, 404);
    return found;
  }
  const profiles = (studioWorkspaceId?: string) => Object.values(S().executionProfiles)
    .filter(p => !studioWorkspaceId || p.studioWorkspaceId === studioWorkspaceId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  /** Checks the parts of a profile against each other: the integration belongs to the harness, the connection can serve it. */
  function checkProfile(input: Record<string, unknown>, studioWorkspaceId: string, current?: ExecutionProfile) {
    const harness = (input.harness ?? current?.harness) as HarnessId;
    if (!HARNESSES.includes(harness)) throw new ScopeError(`harness is one of ${HARNESSES.join(", ")}`, 400);
    const integration = (input.integration ?? (input.harness === undefined ? current?.integration : undefined) ?? "auto") as ExecutionProfile["integration"];
    if (integration !== "auto" && (!Object.hasOwn(integrationLabels, integration) || !integration.startsWith(harness + "."))) {
      throw new ScopeError(`${integration} is not an integration of ${harness}`, 400);
    }
    const connectionId = input.connectionId === undefined ? current?.connectionId : input.connectionId === null || input.connectionId === "" ? undefined : String(input.connectionId);
    if (connectionId) {
      const bound = connection(connectionId);
      if (bound.studioWorkspaceId !== studioWorkspaceId) throw new ScopeError(`${bound.name} belongs to another Studio workspace`, 400);
      if (bound.state !== "active") throw new ScopeError(`${bound.name} was revoked; choose an active connection`, 400);
      if (!PROVIDERS[bound.provider].harnesses.includes(harness)) throw new ScopeError(`${harness} cannot use a ${PROVIDERS[bound.provider].label} connection`, 400);
    }
    let modelTiers: ModelTierTable | undefined = current?.modelTiers;
    if (input.modelTiers !== undefined) {
      try { modelTiers = input.modelTiers === null ? undefined : validateTierLayer(input.modelTiers); } catch (e: any) { throw new ScopeError(e.message, 400); }
    }
    if (modelTiers && Object.keys(modelTiers).some(h => h !== harness)) throw new ScopeError(`a profile's tier table names only its own harness (${harness})`, 400);
    if (modelTiers && !Object.keys(modelTiers).length) modelTiers = undefined;
    return { harness, integration, ...(connectionId && { connectionId }), ...(modelTiers && { modelTiers }) };
  }

  function createProfile(input: Record<string, unknown>, by: string) {
    const studioWorkspaceId = workspaceOf(input.studioWorkspaceId);
    const name = cleanName(input.name, "An execution profile");
    if (profiles(studioWorkspaceId).some(p => p.name.toLowerCase() === name.toLowerCase())) throw new ScopeError(`a profile named ${name} already exists`, 409);
    const at = nowIso();
    const created: ExecutionProfile = { id: newId("XP").toLowerCase(), studioWorkspaceId, name, ...checkProfile(input, studioWorkspaceId), revision: 1, createdAt: at, createdBy: by };
    d.store.mutate(s => { s.executionProfiles[created.id] = created; });
    record("execution.profile.saved", by, { profileId: created.id, studioWorkspaceId, revision: 1, harness: created.harness, connectionId: created.connectionId ?? null });
    return created;
  }
  function updateProfile(id: string, input: Record<string, unknown>, by: string) {
    const current = profile(id);
    guard(current, input.revision, "profile");
    const name = input.name === undefined ? current.name : cleanName(input.name, "An execution profile");
    if (name !== current.name && profiles(current.studioWorkspaceId).some(p => p.id !== id && p.name.toLowerCase() === name.toLowerCase())) throw new ScopeError(`a profile named ${name} already exists`, 409);
    const next = checkProfile(input, current.studioWorkspaceId, current);
    d.store.mutate(() => {
      delete current.connectionId; delete current.modelTiers;
      Object.assign(current, { name, ...next, revision: current.revision + 1, updatedAt: nowIso(), updatedBy: by });
    });
    record("execution.profile.saved", by, { profileId: id, studioWorkspaceId: current.studioWorkspaceId, revision: current.revision, harness: current.harness, connectionId: current.connectionId ?? null });
    return current;
  }
  /** Removes a profile no scope and no open task names. Plans that pinned it keep their copy. */
  function deleteProfile(id: string, revision: unknown, by: string) {
    const current = profile(id);
    if (revision !== undefined && Number(revision) !== current.revision) throw new ScopeError("This profile changed since you loaded it.", 409, { code: "stale-revision", current });
    const s = S();
    const named = [s.settings.installation?.defaults, ...Object.values(s.studioWorkspaces).map(w => w.settings.defaults), ...Object.values(s.projects).map(p => p.settings.defaults),
      ...Object.values(s.repositorySettings).map(r => r.defaults)].some(defaults => defaults?.executionProfile === id)
      || Object.values(s.initiatives).some(t => t.executionProfile === id && (t.status === "draft" || t.status === "planned"));
    if (named) throw new ScopeError(`${current.name} is still chosen by a workspace, project, repository or open task; choose another profile there first`, 409);
    d.store.mutate(st => { delete st.executionProfiles[id]; });
    record("execution.profile.deleted", by, { profileId: id, studioWorkspaceId: current.studioWorkspaceId });
    return { deleted: id };
  }

  // ───────── what a plan and a run use ─────────
  /**
   * The profile a new plan for this task pins: the task's effective `executionProfile` (task → repository → project →
   * workspace → installation, locks honoured). Undefined when none is set: the plan routes exactly as before profiles.
   */
  function planProfile(initiativeId: string): PlanExecutionProfile | undefined {
    const ini = S().initiatives[initiativeId];
    if (!ini) return undefined;
    const effective = d.scope.value({ initiativeId }, "executionProfile");
    if (!effective.value) return undefined;
    const chosen = S().executionProfiles[effective.value];
    if (!chosen) throw new ScopeError(`The execution profile chosen by the ${effective.source} no longer exists. Choose another in Settings.`, 409);
    if (chosen.studioWorkspaceId !== d.scope.workspaceOfTask(ini)) throw new ScopeError(`The execution profile ${chosen.name} belongs to another Studio workspace than this task.`, 409);
    return { id: chosen.id, revision: chosen.revision, name: chosen.name, harness: chosen.harness, integration: chosen.integration,
      ...(chosen.connectionId && { connectionId: chosen.connectionId }), ...(chosen.modelTiers && { modelTiers: structuredClone(chosen.modelTiers) }), source: effective.source };
  }

  /**
   * Whether a pinned profile's connection can carry a run now, and the hosts its Docker egress may reach. Checked before the
   * environment is compiled and again just before the first turn.
   */
  function route(pinned: PlanExecutionProfile | undefined): { hosts?: string[]; blocked?: string; connection?: ModelConnection } {
    if (!pinned?.connectionId) return {};
    const bound = S().modelConnections[pinned.connectionId];
    if (!bound) return { blocked: `The model connection of profile ${pinned.name} no longer exists. Bind the profile to a connection, then make a new plan.` };
    if (bound.state === "revoked") {
      return { blocked: `Model connection ${bound.name} was revoked${bound.revokedBy ? ` by ${bound.revokedBy}` : ""} on ${bound.revokedAt?.slice(0, 10) ?? "an earlier date"}. Bind profile ${pinned.name} to an active connection, then make a new plan.`, connection: bound };
    }
    if (!d.secrets.has(keyScope(bound.id), MODEL_KEY)) return { blocked: `Model connection ${bound.name} has no key. Replace its key in Settings → Connections.`, connection: bound };
    return { hosts: [...bound.hosts], connection: bound };
  }

  /**
   * model-broker: the route Studio's model proxy signs a bound run's requests with: the connection's base URL (or the provider's
   * API) and its key. Only the engine asks, for a run whose physical plan is brokered, and hands it to the Docker runtime in
   * memory; it is never recorded, emitted or rendered. Undefined when the connection cannot carry a run now.
   */
  function broker(pinned: PlanExecutionProfile): ModelBrokerGrant | undefined {
    const { connection: bound, blocked } = route(pinned);
    if (!bound || blocked) return undefined;
    const key = d.secrets.read(keyScope(bound.id), MODEL_KEY);
    if (!key) return undefined;
    return { connectionId: bound.id, provider: bound.provider, origin: bound.baseUrl ?? PROVIDERS[bound.provider].baseUrl, key };
  }

  /**
   * The preflight line for a run bound to a connection: where its model traffic may go, and whose key signs it. model-broker:
   * on a brokered run Studio's model proxy signs every request with the connection's key and egress is the connection's hosts
   * only; elsewhere (an integration that cannot take a base URL, or a run that is not on a local Docker runner) the run keeps
   * the key configured on its runner, and the line says so.
   */
  function preflight(pinned: PlanExecutionProfile, runtime: string, integrationId: HarnessIntegrationId, brokered = false, selectedKey = false): ReadinessResult {
    const bound = route(pinned).connection;
    const name = bound?.name ?? pinned.connectionId;
    const hosts = bound?.hosts.join(", ");
    if (brokered) {
      return { probe: "model connection", ok: true, blocking: false, durationMs: 0,
        detail: `${name} · Docker egress limited to ${hosts}. Studio's model proxy signs this run's model requests with this connection's key; ${integrationId} never holds it.` };
    }
    if (selectedKey) {
      return { probe: "model connection", ok: true, blocking: false, durationMs: 0,
        detail: `${name} · The local native agent uses this connection’s key from Settings → Credentials. Native runs have no egress limit.` };
    }
    const egress = runtime === "docker" ? `Docker egress limited to ${hosts} and ${pinned.harness}'s own model endpoints` : `no egress limit on ${runtime} runs`;
    const runnerKey = RUNNER_KEY[pinned.harness] ? ` (${RUNNER_KEY[pinned.harness]})` : "";
    const why = MODEL_BROKER_INTEGRATIONS[pinned.harness]?.includes(integrationId)
      ? `Studio's model proxy signs requests for ${integrationId} on local Docker runs only`
      : `${integrationId} cannot be pointed at Studio's model proxy`;
    return { probe: "model connection", ok: true, blocking: false, unsupported: true, durationMs: 0,
      detail: `${name} · ${egress}. ${why}, so this run uses the key configured on its runner${runnerKey}, not this connection's key.` };
  }

  return { list, connection: (id: string) => view(connection(id)), create, replaceKey, probe, revoke,
    profiles, profile, createProfile, updateProfile, deleteProfile, planProfile, route, broker, preflight };
}

export type ModelConnectionService = ReturnType<typeof createModelConnectionService>;
