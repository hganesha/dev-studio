import {
  DEFAULT_PROJECT_ID, DEFAULT_STUDIO_WORKSPACE_ID, SCOPED_SETTING_KEYS,
  DEFAULT_APPROVAL_TIMEOUT_MINUTES, // wave3-B4
  type ComplexityLevel, type EffectiveSetting, type EngineeringEvent, type HarnessId, type Initiative, type ModelTierTable, type Project,
  type ScopedDefaults, type ScopedSettingKey, type ScopedSettingsRecord, type SettingLock, type SettingScope, type StudioWorkspace,
  type SkillSpec,
} from "../../../packages/contracts/index.ts";
import { validateSkillProfile } from "../../../packages/skills/profile.ts"; // wave2-B4
import type { OperationalStore } from "../../../packages/persistence/store.ts";
import type { EventLedger } from "../../../packages/evidence-ledger/ledger.ts";
import type { PromptStore } from "../../../packages/prompts/index.ts";
import { effectiveTierTable, validateTierLayer } from "../../../packages/planning-engine/model-tiers.ts";
import { validateRkpOptions } from "../../../packages/repository-intelligence/rkp.ts";
import { newId, nowIso } from "../../../packages/common/canonical.ts";
import { canSee, GLOBAL_SCOPE, type Identity, type ScopePair } from "./access.ts";
import { harnessSettingsOf, resolveHarnessIntegrations, validateHarnessIntegrations, type HarnessIntegrationsSetting } from "./harness-integrations.ts"; // wave2-B3
import type { HarnessIntegrationSettings } from "../../../packages/contracts/index.ts"; // wave2-B3
import type { ModelConnection, PlannerRoute } from "../../../packages/contracts/index.ts"; // wave3-B3

/**
 * Studio workspaces, projects and scoped settings (wave 1, track B2; docs/calm-ui-alignment-plan.md "Scope, persistence,
 * and access"). A setting resolves from the most specific scope that sets it:
 *   explicit task choice → repository → project → Studio workspace → installation → shipped seed.
 * A policy lock on a broader scope pins that scope's value and makes narrower scopes (and task choices) unable to change it.
 * Every write names the revision it was made against; a stale revision is refused with the current record so the person can
 * reload and compare.
 */

/** An error with the HTTP status the API answers with, and an optional body (the current record for a stale write). */
export class ScopeError extends Error {
  constructor(message: string, readonly status: number, readonly body?: Record<string, unknown>) { super(message); }
}

/** The shipped values: the active prompt revisions, the built-in tier table, no repository study, no decomposition. */
const SEED: Required<Pick<ScopedDefaults, "modelTiers" | "decompose">> & ScopedDefaults = { modelTiers: {}, rkp: null, decompose: false,
  approvalTimeoutMinutes: DEFAULT_APPROVAL_TIMEOUT_MINUTES }; // wave3-B4
const SETTABLE_SCOPES = ["installation", "workspace", "project", "repository"] as const;
type SettableScope = typeof SETTABLE_SCOPES[number];
/** Scopes whose policy can lock a key against narrower scopes. */
const LOCKING_SCOPES = new Set<SettableScope>(["installation", "workspace", "project"]);

interface Layer { scope: SettingScope; id: string; defaults: ScopedDefaults; revision: string; locks?: ScopedSettingsRecord["locks"] }
/** A task, a project (optionally with the repositories of a task about to be made in it), or a Studio workspace. */
export type ScopeTarget = { initiativeId: string } | { projectId: string; repositoryId?: string; repositoryIds?: string[] } | { studioWorkspaceId: string };

const has = (defaults: ScopedDefaults, key: ScopedSettingKey) => Object.prototype.hasOwnProperty.call(defaults, key) && defaults[key] !== undefined;
const cleanName = (value: unknown, what: string) => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 80) throw new ScopeError(`${what} needs a name of 1 to 80 characters`, 400);
  return value.trim().replace(/\s+/g, " ");
};
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Merges model tier layers broadest first: a tier a narrower layer names replaces the broader choice for that tier. */
function mergeTiers(layers: (ModelTierTable | undefined)[]): ModelTierTable {
  const out: ModelTierTable = {};
  for (const table of layers) for (const [harness, row] of Object.entries(table ?? {}) as [HarnessId, Partial<Record<ComplexityLevel, object>>][]) {
    out[harness] = { ...out[harness], ...structuredClone(row) };
  }
  return out;
}

export function createScopeService(d: { store: OperationalStore; ledger: EventLedger; prompts: PromptStore;
    /** wave2-B3: the YAML `harnessSettings` of each harness, the seed of `harnessIntegrations` */
    harnessSeed?: () => HarnessIntegrationSettings;
    /** wave2-B4: the skill registry, which a skill profile is checked against */
    skills?: (id: string) => SkillSpec | undefined }) {
  const S = () => d.store.state;

  // ───────── records ─────────
  const projectIdOf = (ini: Pick<Initiative, "projectId">) => ini.projectId ?? DEFAULT_PROJECT_ID;
  function project(id: string): Project {
    const found = S().projects[id];
    if (!found) throw new ScopeError(`unknown project ${id}`, 404);
    return found;
  }
  function workspace(id: string): StudioWorkspace {
    const found = S().studioWorkspaces[id];
    if (!found) throw new ScopeError(`unknown Studio workspace ${id}`, 404);
    return found;
  }
  /** The Studio workspace a task belongs to, through its project. */
  const workspaceOfTask = (ini: Pick<Initiative, "projectId">) => S().projects[projectIdOf(ini)]?.studioWorkspaceId ?? DEFAULT_STUDIO_WORKSPACE_ID;
  const installation = (): ScopedSettingsRecord => S().settings.installation ?? { defaults: {}, revision: 0 };
  const installationDefaults = (): ScopedDefaults => ({ ...installation().defaults,
    ...(S().settings.modelTiers && Object.keys(S().settings.modelTiers!).length && { modelTiers: S().settings.modelTiers }) });
  const repositoryRecord = (id: string): ScopedSettingsRecord => S().repositorySettings[id] ?? { defaults: {}, revision: 0 };
  const event = (eventType: string, by: string, payload: Record<string, unknown>) =>
    d.ledger.emitEvent({ eventType, initiativeId: "-", actor: { type: "human", identity: by }, payload });

  function listProjects(studioWorkspaceId?: string) {
    return Object.values(S().projects).filter(p => !studioWorkspaceId || p.studioWorkspaceId === studioWorkspaceId)
      .sort((a, b) => a.id === DEFAULT_PROJECT_ID ? -1 : b.id === DEFAULT_PROJECT_ID ? 1 : a.createdAt.localeCompare(b.createdAt));
  }
  function checkRepositories(ids: unknown): string[] {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string")) throw new ScopeError("repositoryIds must be a list of repository IDs", 400);
    const unique = [...new Set(ids as string[])];
    const unknown = unique.filter(id => !S().repositories[id] || S().repositories[id].internal);
    if (unknown.length) throw new ScopeError(`not registered: ${unknown.join(", ")}`, 400);
    return unique;
  }
  function createWorkspace(input: { id?: unknown; name?: unknown }, by: string) {
    const name = cleanName(input.name, "A Studio workspace");
    const id = input.id === undefined ? newId("WS").toLowerCase() : String(input.id);
    if (!PROJECT_ID.test(id)) throw new ScopeError("a workspace id is 1 to 40 lowercase letters, digits and dashes", 400);
    if (S().studioWorkspaces[id]) throw new ScopeError(`Studio workspace ${id} already exists`, 409);
    const ws: StudioWorkspace = { id, name, createdAt: nowIso(), createdBy: by, settings: { defaults: {}, revision: 0 } };
    d.store.mutate(s => { s.studioWorkspaces[id] = ws; });
    event("settings.scope.updated", by, { scope: "workspace", id, created: true });
    return ws;
  }
  function createProject(input: { id?: unknown; name?: unknown; repositoryIds?: unknown; studioWorkspaceId?: unknown }, by: string) {
    const name = cleanName(input.name, "A project");
    const studioWorkspaceId = input.studioWorkspaceId === undefined ? DEFAULT_STUDIO_WORKSPACE_ID : String(input.studioWorkspaceId);
    workspace(studioWorkspaceId);
    const id = input.id === undefined ? newId("PRJ").toLowerCase() : String(input.id);
    if (!PROJECT_ID.test(id)) throw new ScopeError("a project id is 1 to 40 lowercase letters, digits and dashes", 400);
    if (S().projects[id]) throw new ScopeError(`project ${id} already exists`, 409);
    if (listProjects(studioWorkspaceId).some(p => p.name.toLowerCase() === name.toLowerCase())) throw new ScopeError(`a project named ${name} already exists`, 409);
    const created: Project = { id, studioWorkspaceId, name, repositoryIds: checkRepositories(input.repositoryIds ?? []), createdAt: nowIso(), createdBy: by,
      revision: 1, settings: { defaults: {}, revision: 0 } };
    d.store.mutate(s => { s.projects[id] = created; });
    event("project.created", by, { projectId: id, studioWorkspaceId, repositories: created.repositoryIds.length });
    return created;
  }
  /** Renames a project or changes its repositories and their order. `revision` must be the one the change was made against. */
  function updateProject(id: string, input: { revision?: unknown; name?: unknown; repositoryIds?: unknown }, by: string) {
    const current = project(id);
    if (input.revision !== current.revision) {
      throw new ScopeError("This project changed since you loaded it. Reload and compare before saving.", 409,
        { code: "stale-revision", current });
    }
    const name = input.name === undefined ? current.name : cleanName(input.name, "A project");
    if (name !== current.name && listProjects(current.studioWorkspaceId).some(p => p.id !== id && p.name.toLowerCase() === name.toLowerCase())) {
      throw new ScopeError(`a project named ${name} already exists`, 409);
    }
    const repositoryIds = input.repositoryIds === undefined ? current.repositoryIds : checkRepositories(input.repositoryIds);
    d.store.mutate(() => { current.name = name; current.repositoryIds = repositoryIds; current.revision += 1; });
    event("project.updated", by, { projectId: id, revision: current.revision, repositories: repositoryIds.length });
    return current;
  }
  function deleteProject(id: string, revision: unknown, by: string) {
    const current = project(id);
    if (id === DEFAULT_PROJECT_ID) throw new ScopeError("the default project cannot be removed", 409);
    if (revision !== undefined && Number(revision) !== current.revision) throw new ScopeError("This project changed since you loaded it.", 409, { code: "stale-revision", current });
    const tasks = Object.values(S().initiatives).filter(ini => projectIdOf(ini) === id).length;
    if (tasks) throw new ScopeError(`${current.name} has ${tasks} task${tasks === 1 ? "" : "s"}; a project with tasks is kept for their history`, 409);
    d.store.mutate(s => { delete s.projects[id]; });
    event("project.deleted", by, { projectId: id });
    return { deleted: id };
  }
  /** A newly registered repository joins the project it was added from, or the default project. */
  function adoptRepository(repositoryId: string, projectId = DEFAULT_PROJECT_ID) {
    const target = S().projects[projectId] ?? S().projects[DEFAULT_PROJECT_ID];
    if (!target || target.repositoryIds.includes(repositoryId) || S().repositories[repositoryId]?.internal) return;
    if (Object.values(S().projects).some(p => p.repositoryIds.includes(repositoryId)) && projectId === DEFAULT_PROJECT_ID) return;
    d.store.mutate(() => { target.repositoryIds = [...target.repositoryIds, repositoryId]; target.revision += 1; });
  }
  /**
   * The project a new task belongs to: the one requested (its repositories must all be members), else the first project,
   * default first, that holds every repository of the task, else the default project.
   */
  /**
   * `visible` limits the choice to projects the creator can see (a restricted identity), so a new task never lands in a
   * workspace its creator cannot read; with none visible the task is refused.
   */
  function projectForTask(repositoryIds: string[], requested?: unknown, visible: (projectId: string) => boolean = () => true): string {
    if (requested !== undefined && requested !== null && requested !== "") {
      const chosen = project(String(requested));
      const outside = repositoryIds.filter(id => !chosen.repositoryIds.includes(id));
      if (outside.length) throw new ScopeError(`${outside.map(id => S().repositories[id]?.name ?? id).join(", ")} ${outside.length === 1 ? "is" : "are"} not in project ${chosen.name}`, 400);
      return chosen.id;
    }
    const found = listProjects().find(p => visible(p.id) && repositoryIds.every(id => p.repositoryIds.includes(id)))?.id;
    if (found) return found;
    if (!visible(DEFAULT_PROJECT_ID)) throw new ScopeError("choose a project you can see that holds every repository of this task", 400);
    return DEFAULT_PROJECT_ID;
  }

  // ───────── resolution ─────────
  /** The scope layers for a task, a project or a workspace, most specific first, ending with the shipped seed. */
  function layers(target: ScopeTarget): { layers: Layer[]; initiative?: Initiative; project?: Project; studioWorkspace: StudioWorkspace; repositoryIds: string[] } {
    let ini: Initiative | undefined, proj: Project | undefined, repositoryIds: string[] = [];
    if ("initiativeId" in target) {
      ini = S().initiatives[target.initiativeId];
      if (!ini) throw new ScopeError("unknown initiative", 404);
      proj = project(projectIdOf(ini));
      repositoryIds = ini.repositoryIds;
    } else if ("projectId" in target) {
      proj = project(target.projectId);
      repositoryIds = target.repositoryIds ?? (target.repositoryId ? [target.repositoryId] : []);
    }
    const ws = workspace(proj ? proj.studioWorkspaceId : (target as { studioWorkspaceId: string }).studioWorkspaceId);
    const out: Layer[] = [];
    if (ini) {
      const task: ScopedDefaults = { ...(ini.decompose !== undefined && { decompose: ini.decompose }), ...(ini.rkp !== undefined && { rkp: ini.rkp }),
        ...(ini.executionProfile !== undefined && { executionProfile: ini.executionProfile }), // wave2-B2
        ...(ini.plannerRoute !== undefined && { plannerRoute: ini.plannerRoute }) }; // wave3-B3 (review fix)
      out.push({ scope: "task", id: ini.id, defaults: task, revision: `task:${ini.id}` });
    }
    for (const id of repositoryIds) {
      const record = repositoryRecord(id);
      out.push({ scope: "repository", id, defaults: record.defaults, revision: `repository:${id}:${record.revision}` });
    }
    if (proj) out.push({ scope: "project", id: proj.id, defaults: proj.settings.defaults, locks: proj.settings.locks, revision: `project:${proj.id}:${proj.settings.revision}` });
    out.push({ scope: "workspace", id: ws.id, defaults: ws.settings.defaults, locks: ws.settings.locks, revision: `workspace:${ws.id}:${ws.settings.revision}` });
    out.push({ scope: "installation", id: "installation", defaults: installationDefaults(), locks: installation().locks, revision: `installation:${installation().revision}` });
    out.push({ scope: "seed", id: "seed", defaults: SEED, revision: "seed" });
    return { layers: out, initiative: ini, project: proj, studioWorkspace: ws, repositoryIds };
  }

  function resolveKey(key: ScopedSettingKey, all: Layer[]): EffectiveSetting {
    // the broadest lock wins: it cuts off every narrower layer
    let from = 0, lock: EffectiveSetting["lock"];
    for (let i = all.length - 1; i >= 0; i--) {
      const found = all[i].locks?.[key];
      if (found) { from = i; lock = { ...found, scope: all[i].scope, scopeId: all[i].id }; break; }
    }
    const usable = all.slice(from);
    if (key === "harnessIntegrations") return resolveHarnessIntegrations(usable, lock, d.harnessSeed?.() ?? {}); // wave2-B3
    if (key === "modelTiers") {
      const contributing = usable.filter(l => l.scope !== "seed" && l.defaults.modelTiers && Object.keys(l.defaults.modelTiers).length);
      const top = contributing[0] ?? usable.at(-1)!;
      // the full table (built-in defaults under every layer), so a reader sees exactly what a step would run with
      const value = effectiveTierTable(mergeTiers(usable.slice().reverse().map(l => l.defaults.modelTiers)));
      const below = usable.filter(l => l !== top);
      return { key, value, source: top.scope, ...(top.scope !== "seed" && { sourceId: top.id }), revision: top.revision, ...(lock && { lock }),
        ...(top.scope !== "seed" && { inherited: { value: effectiveTierTable(mergeTiers(below.slice().reverse().map(l => l.defaults.modelTiers))),
          source: (below.find(l => l.scope !== "seed" && l.defaults.modelTiers && Object.keys(l.defaults.modelTiers).length) ?? below.at(-1)!).scope } }) };
    }
    const index = usable.findIndex(l => has(l.defaults, key));
    const top = usable[index];
    const next = usable.slice(index + 1).find(l => has(l.defaults, key));
    const repositories = usable.filter(l => l.scope === "repository" && has(l.defaults, key));
    const conflicts = repositories.length > 1 && repositories.some(l => JSON.stringify(l.defaults[key]) !== JSON.stringify(repositories[0].defaults[key]))
      ? repositories.map(l => ({ repositoryId: l.id, value: l.defaults[key] })) : undefined;
    return { key, value: top?.defaults[key] ?? null, source: top?.scope ?? "seed", ...(top && top.scope !== "seed" && { sourceId: top.id }),
      revision: top?.revision ?? "seed", ...(lock && { lock }),
      ...(next && top.scope !== "seed" && { inherited: { value: next.defaults[key], source: next.scope, ...(next.scope !== "seed" && { sourceId: next.id }) } }),
      ...(conflicts && { conflicts }) };
  }

  /** `GET /api/effective-settings`: every scoped setting for a task, a project or a workspace, with its source, revision and any lock. */
  function effective(target: ScopeTarget) {
    const { layers: all, initiative, project: proj, studioWorkspace: ws, repositoryIds } = layers(target);
    const settings = Object.fromEntries(SCOPED_SETTING_KEYS.map(key => [key, resolveKey(key, all)])) as Record<ScopedSettingKey, EffectiveSetting>;
    return {
      scope: { studioWorkspaceId: ws.id, ...(proj && { projectId: proj.id }), repositoryIds, ...(initiative && { initiativeId: initiative.id }) },
      order: ["task", "repository", "project", "workspace", "installation", "seed"] as SettingScope[],
      settings,
      revisions: {
        installation: installation().revision, workspace: ws.settings.revision, ...(proj && { project: proj.settings.revision }),
        repositories: Object.fromEntries(repositoryIds.map(id => [id, repositoryRecord(id).revision])),
      },
    };
  }
  const value = <K extends ScopedSettingKey>(target: ScopeTarget, key: K) => resolveKey(key, layers(target).layers) as EffectiveSetting<ScopedDefaults[K] | null>;

  /** Refuses an explicit task choice that a policy lock forbids. */
  function assertTaskChoice(target: ScopeTarget, key: ScopedSettingKey, chosen: unknown) {
    const resolved = resolveKey(key, layers(target).layers.filter(l => l.scope !== "task"));
    if (resolved.lock && chosen !== undefined && JSON.stringify(chosen ?? null) !== JSON.stringify(resolved.value ?? null)) {
      throw new ScopeError(`Policy locked: ${key} is set by the ${resolved.lock.scope} (${resolved.lock.reason})`, 423, { code: "policy-locked", lock: resolved.lock });
    }
  }

  /**
   * The model tier table for a task's repositories, project and workspace over the installation table, and which scope
   * named each tier (for the attempt's record). The engine layers a runner's and an environment's own defaults over it.
   */
  function tierTableFor(initiativeId: string): { table: ModelTierTable; locked: boolean; sourceOf(harness: HarnessId, level: ComplexityLevel): { source: "repository" | "project" | "workspace"; id: string } | undefined } | undefined {
    if (!S().initiatives[initiativeId]) return undefined;
    const all = layers({ initiativeId }).layers;
    const resolved = resolveKey("modelTiers", all);
    const from = resolved.lock ? all.findIndex(l => l.scope === resolved.lock!.scope && l.id === resolved.lock!.scopeId) : 0;
    const usable = all.slice(from);
    return {
      table: resolved.value as ModelTierTable,
      locked: !!resolved.lock,
      sourceOf(harness, level) {
        const layer = usable.find(l => l.defaults.modelTiers?.[harness]?.[level]);
        return layer && (layer.scope === "repository" || layer.scope === "project" || layer.scope === "workspace") ? { source: layer.scope, id: layer.id } : undefined;
      },
    };
  }

  // wave2-B3: what `selectIntegration` receives for one harness of a task (or, with "installation", for the installation
  // alone): the most specific scope's entry over the YAML seed, and the scope that chose it.
  function harnessSettingsFor(target: ScopeTarget | "installation", harness: HarnessId) {
    if (target !== "installation" && "initiativeId" in target && !S().initiatives[target.initiativeId]) return undefined;
    const all = target === "installation" ? layers({ studioWorkspaceId: DEFAULT_STUDIO_WORKSPACE_ID }).layers.filter(l => l.scope === "installation" || l.scope === "seed")
      : layers(target).layers;
    const seed = d.harnessSeed?.() ?? {};
    const resolved = resolveKey("harnessIntegrations", all) as HarnessIntegrationsSetting;
    const entry = harnessSettingsOf(resolved, harness, seed);
    // a policy lock pins every harness's entry: an execution profile cannot name another integration (wave 2 review)
    return entry && { ...entry, ...(resolved.lock && { lock: { scope: resolved.lock.scope, reason: resolved.lock.reason } }) };
  }

  // wave3-B4: how long a task's permission requests wait for an answer, in minutes (the engine caps it at the attempt's limit)
  function approvalTimeoutFor(initiativeId: string): number {
    if (!S().initiatives[initiativeId]) return DEFAULT_APPROVAL_TIMEOUT_MINUTES;
    const resolved = value({ initiativeId }, "approvalTimeoutMinutes").value;
    return typeof resolved === "number" && resolved > 0 ? resolved : DEFAULT_APPROVAL_TIMEOUT_MINUTES;
  }

  // ───────── writes ─────────
  function record(scope: SettableScope, id: string): ScopedSettingsRecord {
    if (scope === "installation") return { ...installation(), defaults: installationDefaults() };
    if (scope === "workspace") return workspace(id).settings;
    if (scope === "project") return project(id).settings;
    if (!S().repositories[id] || S().repositories[id].internal) throw new ScopeError("unknown repository", 404);
    return repositoryRecord(id);
  }
  function settableScope(scope: unknown): SettableScope {
    if (!SETTABLE_SCOPES.includes(scope as SettableScope)) throw new ScopeError(`scope is one of ${SETTABLE_SCOPES.join(", ")}`, 400);
    return scope as SettableScope;
  }
  function readScope(scopeName: unknown, id: string) {
    const scope = settableScope(scopeName);
    return { scope, id: scope === "installation" ? "installation" : id, ...record(scope, id) };
  }
  function checkValue(key: ScopedSettingKey, raw: unknown, workspaceOfScope?: () => string | undefined): unknown {
    switch (key) {
      case "planningVariant": case "briefVariant": {
        if (typeof raw !== "string" || !raw.trim()) throw new ScopeError(`${key} names a prompt variant`, 400);
        try { d.prompts.pick(key === "planningVariant" ? "planning.decompose" : "dispatch.task-brief", raw.trim()); }
        catch (e: any) { throw new ScopeError(e.message, 400); }
        return raw.trim();
      }
      case "modelTiers": try { return validateTierLayer(raw); } catch (e: any) { throw new ScopeError(e.message, 400); }
      case "rkp": try { return raw === null ? null : validateRkpOptions(raw) ?? null; } catch (e: any) { throw new ScopeError(e.message, 400); }
      case "decompose": if (typeof raw !== "boolean") throw new ScopeError("decompose is true or false", 400); return raw;
      case "harnessIntegrations": try { return validateHarnessIntegrations(raw); } catch (e: any) { throw new ScopeError(e.message, 400); } // wave2-B3
      case "skillProfile": // wave2-B4
        try { return validateSkillProfile(raw, id => d.skills?.(id)); } catch (e: any) { throw new ScopeError(e.message, 400); }
      case "executionProfile": return checkProfileChoice(raw, workspaceOfScope?.(), "executionProfile"); // wave2-B2
      case "approvalTimeoutMinutes": // wave3-B4: minutes, fractions allowed; the attempt's own time limit still caps it
        if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0 || raw > 1440) {
          throw new ScopeError("approvalTimeoutMinutes is a number of minutes above 0 and at most 1440", 400);
        }
        return raw;
      case "plannerRoute": return checkPlannerRoute(raw, S().modelConnections ?? {}, workspaceOfScope?.()); // wave3-B3
    }
  }
  // wave2-B2: an execution profile choice names a profile of the same Studio workspace (any workspace for the installation
  // or a repository, which can sit in several; a task resolving to another workspace's profile is refused at planning)
  function checkProfileChoice(raw: unknown, studioWorkspaceId: string | undefined, what: string): string {
    if (typeof raw !== "string" || !raw.trim()) throw new ScopeError(`${what} names an execution profile`, 400);
    const found = S().executionProfiles?.[raw.trim()];
    if (!found) throw new ScopeError(`unknown execution profile ${raw.trim()}`, 400);
    if (studioWorkspaceId && found.studioWorkspaceId !== studioWorkspaceId) throw new ScopeError(`execution profile ${found.name} belongs to another Studio workspace`, 400);
    return found.id;
  }
  /** wave2-B2: a task's explicit profile choice (or null to inherit again), before its plan is approved; a lock answers 423. */
  function chooseTaskProfile(initiativeId: string, raw: unknown, by: string) {
    const ini = S().initiatives[initiativeId];
    if (!ini) throw new ScopeError("unknown initiative", 404);
    if (ini.status !== "draft" && ini.status !== "planned") throw new ScopeError("Choose the execution profile before the plan is approved. Make a new plan to change it.", 409);
    const chosen = raw === null || raw === undefined || raw === "" ? undefined : checkProfileChoice(raw, workspaceOfTask(ini), "the task's choice");
    if (chosen) assertTaskChoice({ initiativeId }, "executionProfile", chosen);
    d.store.mutate(() => { if (chosen) ini.executionProfile = chosen; else delete ini.executionProfile; });
    d.ledger.emitEvent({ eventType: "settings.scope.updated", initiativeId, actor: { type: "human", identity: by },
      payload: { scope: "task", id: initiativeId, set: chosen ? ["executionProfile"] : [], clear: chosen ? [] : ["executionProfile"] } });
    return value({ initiativeId }, "executionProfile");
  }
  /** wave3-B3 (review fix): a task's own planning route (or null to inherit again), before it is planned; a lock answers 423. */
  function chooseTaskPlannerRoute(initiativeId: string, raw: unknown, by: string) {
    const ini = S().initiatives[initiativeId];
    if (!ini) throw new ScopeError("unknown initiative", 404);
    if (ini.status !== "draft") throw new ScopeError("Choose the planning route before the task is broken into steps.", 409);
    const chosen = raw === null || raw === undefined ? undefined : checkPlannerRoute(raw, S().modelConnections ?? {}, workspaceOfTask(ini));
    if (chosen) assertTaskChoice({ initiativeId }, "plannerRoute", chosen);
    d.store.mutate(() => { if (chosen) ini.plannerRoute = chosen; else delete ini.plannerRoute; });
    d.ledger.emitEvent({ eventType: "settings.scope.updated", initiativeId, actor: { type: "human", identity: by },
      payload: { scope: "task", id: initiativeId, set: chosen ? ["plannerRoute"] : [], clear: chosen ? [] : ["plannerRoute"] } });
    return value({ initiativeId }, "plannerRoute");
  }
  /** The locks of every scope broader than `scope` for this record, by key. */
  function broaderLocks(scope: SettableScope, id: string): Partial<Record<ScopedSettingKey, SettingLock & { scope: SettingScope }>> {
    const out: Partial<Record<ScopedSettingKey, SettingLock & { scope: SettingScope }>> = {};
    const add = (from: SettingScope, locks?: ScopedSettingsRecord["locks"]) => { for (const [k, v] of Object.entries(locks ?? {})) out[k as ScopedSettingKey] ??= { ...v!, scope: from }; };
    // broadest first, so the broadest lock is the one reported
    add("installation", installation().locks);
    if (scope === "installation") return {};
    const workspaces = scope === "workspace" ? [] : scope === "project" ? [project(id).studioWorkspaceId]
      : [...new Set(listProjects().filter(p => p.repositoryIds.includes(id)).map(p => p.studioWorkspaceId))];
    for (const ws of workspaces) add("workspace", workspace(ws).settings.locks);
    if (scope === "repository") for (const p of listProjects().filter(p => p.repositoryIds.includes(id))) add("project", p.settings.locks);
    return out;
  }
  /**
   * Changes a scope's defaults (and, for the installation, a workspace or a project, its policy locks). Body:
   * `{ revision, set?: { key: value }, clear?: [key], lock?: { key: reason }, unlock?: [key] }`. A stale revision answers 409
   * with the current record; a key locked by a broader scope answers 423.
   */
  function writeScope(scopeName: unknown, id: string, body: { revision?: unknown; set?: unknown; clear?: unknown; lock?: unknown; unlock?: unknown }, by: string) {
    const scope = settableScope(scopeName);
    const current = record(scope, id);
    if (body?.revision !== current.revision) {
      throw new ScopeError("These settings changed since you loaded them. Reload and compare before saving.", 409,
        { code: "stale-revision", current: readScope(scope, id) });
    }
    const set = body.set ?? {}, clear = body.clear ?? [], lock = body.lock ?? {}, unlock = body.unlock ?? [];
    const keyed = (keys: unknown[]) => keys.every(k => SCOPED_SETTING_KEYS.includes(k as ScopedSettingKey));
    if (typeof set !== "object" || Array.isArray(set) || !keyed(Object.keys(set)) || !Array.isArray(clear) || !keyed(clear) ||
        typeof lock !== "object" || Array.isArray(lock) || !keyed(Object.keys(lock)) || !Array.isArray(unlock) || !keyed(unlock)) {
      throw new ScopeError(`settings are ${SCOPED_SETTING_KEYS.join(", ")}`, 400);
    }
    if ((Object.keys(lock).length || unlock.length) && !LOCKING_SCOPES.has(scope)) throw new ScopeError("only the installation, a workspace or a project can lock a setting", 400);
    // wave2-B4: a skill profile belongs to the code it describes, so only a project or a repository sets one
    if (Object.prototype.hasOwnProperty.call(set, "skillProfile") && scope !== "project" && scope !== "repository") {
      throw new ScopeError("A skill profile is set on a project or on a repository", 400);
    }
    const locked = broaderLocks(scope, id);
    for (const key of [...Object.keys(set), ...clear] as ScopedSettingKey[]) {
      const found = locked[key];
      if (found) throw new ScopeError(`Policy locked: ${key} is set by the ${found.scope} (${found.reason})`, 423, { code: "policy-locked", lock: found });
    }
    const next: ScopedDefaults = { ...current.defaults };
    const workspaceOfScope = () => scope === "workspace" ? id : scope === "project" ? project(id).studioWorkspaceId : undefined; // wave2-B2
    for (const [key, raw] of Object.entries(set) as [ScopedSettingKey, unknown][]) (next as Record<string, unknown>)[key] = checkValue(key, raw, workspaceOfScope);
    for (const key of clear as ScopedSettingKey[]) delete next[key];
    const locks = { ...current.locks };
    for (const [key, reason] of Object.entries(lock) as [ScopedSettingKey, unknown][]) {
      if (typeof reason !== "string" || !reason.trim()) throw new ScopeError("a lock needs a reason", 400);
      locks[key] = { reason: reason.trim().slice(0, 200), by, at: nowIso() };
    }
    for (const key of unlock as ScopedSettingKey[]) delete locks[key];
    const stamp = { revision: current.revision + 1, updatedAt: nowIso(), updatedBy: by };
    d.store.mutate(s => {
      const saved: ScopedSettingsRecord = { defaults: next, ...(Object.keys(locks).length && { locks }), ...stamp };
      if (scope === "installation") {
        const { modelTiers, ...rest } = next;
        s.settings = { ...s.settings, modelTiers: modelTiers ?? {}, installation: { ...saved, defaults: rest } };
      } else if (scope === "workspace") s.studioWorkspaces[id].settings = saved;
      else if (scope === "project") s.projects[id].settings = saved;
      else s.repositorySettings[id] = saved;
    });
    event("settings.scope.updated", by, { scope, id, revision: stamp.revision, set: Object.keys(set), clear, lock: Object.keys(lock), unlock });
    return readScope(scope, id);
  }
  /** The installation's tier table changed through Settings → Agents → Model tiers: bump the guard for scoped writers. */
  function touchInstallation(by: string) {
    d.store.mutate(s => { const i = s.settings.installation ?? { defaults: {}, revision: 0 };
      s.settings.installation = { ...i, revision: i.revision + 1, updatedAt: nowIso(), updatedBy: by }; });
  }

  // ───────── where resources live (access checks) ─────────
  const pairOfProject = (id: string): ScopePair[] => S().projects[id] ? [{ studioWorkspaceId: S().projects[id].studioWorkspaceId, projectId: id }] : [];
  const ofInitiative = (id?: string): ScopePair[] => {
    const ini = id ? S().initiatives[id] : undefined;
    return ini ? pairOfProject(projectIdOf(ini)) : [];
  };
  const ofRepository = (id?: string): ScopePair[] => {
    if (!id || !S().repositories[id]) return [];
    const pairs = listProjects().filter(p => p.repositoryIds.includes(id)).map(p => ({ studioWorkspaceId: p.studioWorkspaceId, projectId: p.id }));
    // a repository in no project stays in the default workspace (it was registered before projects, or taken out of one)
    return pairs.length ? pairs : [{ studioWorkspaceId: DEFAULT_STUDIO_WORKSPACE_ID }];
  };
  const ofPlan = (id?: string) => ofInitiative(id ? S().plans[id]?.initiativeId : undefined);
  const ofExecution = (id?: string) => ofInitiative(id ? S().executions[id]?.initiativeId : undefined);
  const ofEnvironment = (id?: string) => ofExecution(id ? S().environments[id]?.executionId : undefined);
  const ofBatch = (id?: string) => ofInitiative(id ? S().batches[id]?.initiativeId : undefined);
  const ofDelivery = (id?: string) => {
    const delivery = id ? S().deliveries[id] : undefined;
    return delivery?.batchId ? ofBatch(delivery.batchId) : ofExecution(delivery?.executionId);
  };
  const ofWorkspace = (id?: string): ScopePair[] => id && S().studioWorkspaces[id] ? [{ studioWorkspaceId: id }] : [];
  /** Installation-wide events (runners, the registry, prompts, settings) are visible to everyone signed in. */
  function ofEvent(e: EngineeringEvent): ScopePair[] {
    if (e.initiativeId && e.initiativeId !== "-") return ofInitiative(e.initiativeId);
    const payload = e.payload as { repositoryId?: string; projectId?: string; scope?: string; id?: string } | undefined;
    if (payload?.repositoryId) return ofRepository(payload.repositoryId);
    if (payload?.projectId) return pairOfProject(payload.projectId).length ? pairOfProject(payload.projectId) : [{ studioWorkspaceId: GLOBAL_SCOPE }];
    if (payload?.scope === "workspace" && payload.id) return ofWorkspace(payload.id);
    if (payload?.scope === "project" && payload.id) return pairOfProject(payload.id);
    if (payload?.scope === "repository" && payload.id) return ofRepository(payload.id);
    return [{ studioWorkspaceId: GLOBAL_SCOPE }];
  }
  /** Every record that refers to a stored artifact, as the scopes it lives in; an artifact nobody refers to has none. */
  function ofArtifact(hex: string): ScopePair[] {
    const pairs: ScopePair[] = [];
    for (const e of d.ledger.query()) if (e.artifactRefs?.some(ref => ref.includes(hex))) pairs.push(...ofEvent(e));
    const scan = <T>(records: Record<string, T>, where: (r: T) => ScopePair[]) => {
      for (const r of Object.values(records)) if (JSON.stringify(r).includes(hex)) pairs.push(...where(r));
    };
    const s = S();
    scan(s.executions, r => ofInitiative(r.initiativeId));
    scan(s.plans, r => ofInitiative(r.initiativeId));
    scan(s.changeSets, r => ofExecution(r.executionId));
    scan(s.batches, r => ofInitiative(r.initiativeId));
    scan(s.deliveries, r => ofDelivery(r.id));
    scan(s.repositoryKnowledge, r => ofRepository(r.repositoryId));
    scan(s.profiles, r => ofRepository(r.repositoryId));
    scan(s.snapshots, r => ofRepository(r.repositoryId));
    return pairs;
  }
  /** A filter for an identity's event stream. */
  const eventVisible = (identity: Identity | undefined) => (e: EngineeringEvent) => canSee(identity, ofEvent(e));

  return {
    projectIdOf, workspaceOfTask, listProjects, project, workspace, createWorkspace, createProject, updateProject, deleteProject, adoptRepository, projectForTask,
    effective, value, assertTaskChoice, tierTableFor, readScope, writeScope, touchInstallation,
    harnessSettingsFor, // wave2-B3
    chooseTaskProfile, // wave2-B2
    chooseTaskPlannerRoute, // wave3-B3 (review fix)
    approvalTimeoutFor, // wave3-B4
    scopesOf: { initiative: ofInitiative, repository: ofRepository, plan: ofPlan, execution: ofExecution, environment: ofEnvironment, batch: ofBatch,
      delivery: ofDelivery, project: pairOfProject, workspace: ofWorkspace, event: ofEvent, artifact: ofArtifact },
    eventVisible,
  };
}

export type ScopeService = ReturnType<typeof createScopeService>;

// wave3-B3: planner routes (apps/control-plane/src/planner-route.ts)
/** Harnesses a planner route can name (OpenCode is not offered for planning). */
export const PLANNING_HARNESSES: HarnessId[] = ["pi", "claude", "codex"];
/**
 * Checks a `plannerRoute` value as a scope saves it. `studioWorkspaceId` is the scope's workspace, when it has one (the
 * installation and a repository have none; a task resolving to another workspace's connection is refused at planning).
 * Whether the connection's last test listed the model is checked at planning, since a test can change after this is saved.
 */
export function checkPlannerRoute(raw: unknown, connections: Record<string, ModelConnection>, studioWorkspaceId?: string): PlannerRoute {
  const value = raw as Record<string, unknown> | null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ScopeError("plannerRoute is { kind: \"harness\" } or { kind: \"api\", connectionId, model }", 400);
  if (value.kind === "harness") {
    const extra = Object.keys(value).filter(k => k !== "kind" && k !== "harness");
    if (extra.length) throw new ScopeError(`a harness planner route has no ${extra.join(", ")}`, 400);
    if (value.harness === undefined || value.harness === null || value.harness === "") return { kind: "harness" };
    if (!PLANNING_HARNESSES.includes(value.harness as HarnessId)) throw new ScopeError(`a planning harness is one of ${PLANNING_HARNESSES.join(", ")}`, 400);
    return { kind: "harness", harness: value.harness as HarnessId };
  }
  if (value.kind !== "api") throw new ScopeError("plannerRoute.kind is harness or api", 400);
  const extra = Object.keys(value).filter(k => !["kind", "connectionId", "model", "allowHarnessFallback"].includes(k));
  if (extra.length) throw new ScopeError(`an API planner route has no ${extra.join(", ")}`, 400);
  const connectionId = typeof value.connectionId === "string" ? value.connectionId.trim() : "";
  const bound = connections[connectionId];
  if (!bound) throw new ScopeError(`unknown model connection ${connectionId || "(none given)"}`, 400);
  if (studioWorkspaceId && bound.studioWorkspaceId !== studioWorkspaceId) throw new ScopeError(`${bound.name} belongs to another Studio workspace`, 400);
  if (bound.state !== "active") throw new ScopeError(`${bound.name} was revoked; choose an active connection`, 400);
  const model = typeof value.model === "string" ? value.model.trim() : "";
  if (!model || model.length > 200 || /\s/.test(model)) throw new ScopeError("an API planner route names one model, as the connection's test listed it", 400);
  if (value.allowHarnessFallback !== undefined && typeof value.allowHarnessFallback !== "boolean") throw new ScopeError("allowHarnessFallback is true or false", 400);
  return { kind: "api", connectionId: bound.id, model, ...(value.allowHarnessFallback === true && { allowHarnessFallback: true }) };
}
