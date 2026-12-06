import type { RunEnvironment, RunnerRegistration } from "../../../packages/contracts/index.ts";
import type { OperationalStore } from "../../../packages/persistence/store.ts";
import type { EventLedger } from "../../../packages/evidence-ledger/ledger.ts";
import { kindAllows, type SecretScope, type SecretStore } from "../../../packages/persistence/secrets.ts";
import { ENVIRONMENT_RUNTIMES, checkEnvironment } from "../../../packages/environment-factory/run-environments.ts";
import { TIER_SUPPORT, validateTierLayer } from "../../../packages/planning-engine/model-tiers.ts";
import { nowIso } from "../../../packages/common/canonical.ts";

/** Who may change secrets: a signed-in person. A runner identity, or a server with no sign-in configured, may not. */
export interface Actor { id: string; role: string }
export function person(actor: Actor | undefined): string {
  if (!actor) throw Object.assign(new Error("Secrets can only be changed by a signed-in person. Start the server with DEVSTUDIO_AUTH_FILE and sign in."), { status: 403 });
  if (actor.role === "runner") throw Object.assign(new Error("A runner cannot change secrets"), { status: 403 });
  return actor.id;
}

/**
 * Environments, runner settings and their secrets (remediation items 7.4 and 7.7). Nothing here returns a secret's value:
 * the views carry only whether each secret is set, when it last changed and by whom.
 */
export function createEnvironmentService(d: { store: OperationalStore; ledger: EventLedger; secrets: SecretStore;
  runnerInventory: () => RunnerRegistration[]; isLocalRunner: (id: string) => boolean }) {
  const settings = () => d.store.state.settings ?? (d.store.state.settings = {});
  const environments = () => Object.values(settings().environments ?? {});
  const record = (eventType: string, by: string, payload: Record<string, unknown>) =>
    d.ledger.emitEvent({ eventType, initiativeId: "-", actor: { type: "human", identity: by }, payload });

  const scopeOf = (kind: unknown, id: unknown): SecretScope => {
    if (kind === "environment" && typeof id === "string" && settings().environments?.[id]) return { kind, id };
    if (kind === "runner" && typeof id === "string" && d.store.state.runners[id] && !d.store.state.runners[id].declaredOnly) return { kind, id };
    throw Object.assign(new Error(kind === "runner" ? "Unknown runner" : "Unknown environment"), { status: 404 });
  };
  // only the kinds an environment or runner may own (a GitHub App's key belongs to its connection, in Settings → Connections)
  const ownable = () => Object.entries(d.secrets.kinds).filter(([, kind]) => kindAllows(kind, "environment") || kindAllows(kind, "runner"));
  const secretsOf = (scope: SecretScope) => ownable().filter(([, kind]) => kindAllows(kind, scope.kind)).map(([name, kind]) => {
    const info = d.secrets.list(scope).find(s => s.name === name);
    return { name, label: kind.label, set: Boolean(info), ...(info && { updatedAt: info.updatedAt, updatedBy: info.updatedBy }) };
  });

  function view() {
    const runners = d.runnerInventory().filter(r => !r.declaredOnly).map(r => ({
      runnerId: r.runnerId, poolId: r.poolId, runtimes: r.runtimes, status: r.status, local: d.isLocalRunner(r.runnerId),
      lastHeartbeat: r.lastHeartbeat, modelTiers: settings().runnerModelTiers?.[r.runnerId] ?? {}, secrets: secretsOf({ kind: "runner", id: r.runnerId }),
    }));
    return {
      environments: environments().map(e => ({ ...e, modelTiers: e.modelTiers ?? {}, secrets: secretsOf({ kind: "environment", id: e.id }) })),
      runners,
      runtimes: ENVIRONMENT_RUNTIMES,
      secretNames: ownable().map(([name, s]) => ({ name, label: s.label, use: s.use, reach: s.reach ?? "controller" })),
      tierSupport: TIER_SUPPORT,
    };
  }

  function saveEnvironment(input: Record<string, unknown>, by = "studio-user") {
    const checked = checkEnvironment(input ?? {}, environments());
    const before = settings().environments?.[checked.id];
    const next: RunEnvironment = { ...checked, createdAt: before?.createdAt ?? nowIso(), createdBy: before?.createdBy ?? by };
    d.store.mutate(s => { s.settings = { ...s.settings, environments: { ...s.settings?.environments, [next.id]: next } }; });
    record("settings.environment.saved", by, { environmentId: next.id, runtime: next.runtime, pool: next.pool ?? null, created: !before });
    return view();
  }

  function deleteEnvironment(id: string, by = "studio-user") {
    if (!settings().environments?.[id]) throw Object.assign(new Error("Unknown environment"), { status: 404 });
    const removed = d.secrets.removeAll({ kind: "environment", id });
    d.store.mutate(s => { const { [id]: _gone, ...rest } = s.settings.environments ?? {}; s.settings.environments = rest; });
    record("settings.environment.deleted", by, { environmentId: id, secretsRemoved: removed });
    return view();
  }

  function setRunnerTiers(runnerId: string, table: unknown, by = "studio-user") {
    scopeOf("runner", runnerId);
    const layer = table === null ? {} : validateTierLayer(table);
    d.store.mutate(s => {
      const { [runnerId]: _old, ...rest } = s.settings.runnerModelTiers ?? {};
      s.settings = { ...s.settings, runnerModelTiers: Object.keys(layer).length ? { ...rest, [runnerId]: layer } : rest };
    });
    record("settings.runner_tiers.updated", by, { runnerId, harnesses: Object.keys(layer) });
    return view();
  }

  /** Forget a runner daemon: its registration, its model-tier defaults and its secrets. It registers afresh if it reconnects. */
  function deleteRunner(runnerId: string, by = "studio-user") {
    const runner = d.store.state.runners[runnerId];
    if (!runner || runner.declaredOnly) throw Object.assign(new Error("Unknown runner"), { status: 404 });
    if (d.isLocalRunner(runnerId) || runner.poolId === "local") throw new Error("This machine's own runner cannot be removed");
    if (Object.values(d.store.state.leases).some(l => l.runnerId === runnerId && l.status === "active")) throw new Error("The runner is running a step; remove it once that step has finished");
    const removed = d.secrets.removeAll({ kind: "runner", id: runnerId });
    d.store.mutate(s => {
      delete s.runners[runnerId];
      if (s.settings.runnerCredentials) delete s.settings.runnerCredentials[runnerId];
      if (s.settings.runnerModelTiers) { const { [runnerId]: _old, ...rest } = s.settings.runnerModelTiers; s.settings.runnerModelTiers = rest; }
    });
    d.ledger.emitEvent({ eventType: "runner.removed", initiativeId: "-", runnerId, actor: { type: "human", identity: by }, payload: { secretsRemoved: removed } });
    return view();
  }

  /** Set or replace a secret. The value is checked, encrypted and stored; it is never echoed, logged or recorded. */
  function setSecret(kind: unknown, id: unknown, name: unknown, value: unknown, actor: Actor | undefined) {
    const by = person(actor);
    const scope = scopeOf(kind, id);
    if (!d.secrets.isKnown(name)) throw new Error(`Unknown secret; known secrets: ${Object.keys(d.secrets.kinds).join(", ")}`);
    const { replaced, info } = d.secrets.set(scope, name, value, by);
    record("settings.secret.set", by, { scope: scope.kind, owner: scope.id, name, replaced });
    return { name, set: true, replaced, updatedAt: info.updatedAt, updatedBy: info.updatedBy };
  }

  function removeSecret(kind: unknown, id: unknown, name: unknown, actor: Actor | undefined) {
    const by = person(actor);
    const scope = scopeOf(kind, id);
    if (!d.secrets.isKnown(name)) throw new Error("Unknown secret");
    if (!d.secrets.remove(scope, name)) throw Object.assign(new Error("That secret is not set"), { status: 404 });
    record("settings.secret.removed", by, { scope: scope.kind, owner: scope.id, name });
    return { name, set: false };
  }

  return { view, saveEnvironment, deleteEnvironment, setRunnerTiers, deleteRunner, setSecret, removeSecret };
}
