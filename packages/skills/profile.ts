import type { EffectiveSetting, ProfileSkillOrigin, RepositoryProfile, SkillLockEntry, SkillProfileEntry, SkillSpec, WorkPackage } from "../contracts/index.ts";
import { BINDING_POLICIES, lockEntry } from "./lock.ts";

/**
 * Project skill profiles (wave 2 B4; docs/harness-skills-catalog.md §3). A profile is an ordered list of domain skills,
 * each with an optional binding policy, set on a project or a repository through the scoped setting `skillProfile`.
 * Planning locks a change step's profile skills after its workflow and domain skills, exactly as it locks those: the
 * skill joins `spec.skills` (so its requirements shape the environment) and `spec.skillLock` (with its bundle digest).
 * An approver may drop or reorder profile skills until the plan is approved.
 */
export const MAX_PROFILE_SKILLS = 12;

type Lookup = (id: string) => SkillSpec | undefined;

/** Validates a `skillProfile` value against the skill registry and returns it in its normal form. Throws with a plain reason. */
export function validateSkillProfile(raw: unknown, lookup: Lookup, lock: (skill: SkillSpec) => SkillLockEntry = s => lockEntry(s)): SkillProfileEntry[] {
  if (!Array.isArray(raw)) throw new Error("skillProfile is an ordered list of skills");
  if (raw.length > MAX_PROFILE_SKILLS) throw new Error(`a skill profile holds at most ${MAX_PROFILE_SKILLS} skills`);
  const out: SkillProfileEntry[] = [];
  for (const item of raw) {
    const entry = typeof item === "string" ? { skill: item } : item;
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.skill !== "string" || !entry.skill.trim()) {
      throw new Error("each skill in a profile is a skill ID, or { skill, bindingPolicy }");
    }
    const extra = Object.keys(entry).filter(k => k !== "skill" && k !== "bindingPolicy");
    if (extra.length) throw new Error(`${entry.skill}: unknown field ${extra.join(", ")}`);
    const id = entry.skill.trim();
    const skill = lookup(id);
    if (!skill) throw new Error(`${id} is not a registered skill`);
    if (skill.workflow) throw new Error(`${id} is a workflow skill; a task's workflow chooses it, not a profile`);
    if (out.some(e => e.skill === id)) throw new Error(`${id} is in the profile twice`);
    if (entry.bindingPolicy !== undefined) {
      if (!BINDING_POLICIES.includes(entry.bindingPolicy)) throw new Error(`${id}: bindingPolicy must be one of ${BINDING_POLICIES.join(", ")}`);
      if (!skill.bundle) throw new Error(`${id} has no bundle, so it always runs from the task brief and takes no binding policy`);
    }
    if (skill.bundle) {
      try { lock(skill); } catch (e) { throw new Error(`${id} cannot be locked: ${(e as Error)?.message ?? e}`); }
    }
    out.push({ skill: id, ...(entry.bindingPolicy && { bindingPolicy: entry.bindingPolicy }) });
  }
  return out;
}

// ───────── suggestions from the repository scanner ─────────

export interface ProfileSuggestion {
  /** the suggested profile, in catalog order */
  entries: SkillProfileEntry[];
  /** why each skill is suggested: the scanner fact or framework that points to it */
  reasons: { skill: string; repositoryId: string; repository: string; why: string; path?: string }[];
}

/**
 * Suggests a profile from the scanner's facts (catalog §3), in the catalog's order: schema design before migration,
 * UI design before browser tests. A database fact (SQL migrations, a driver, a compose service) suggests the database
 * skills; Playwright suggests browser tests; a web UI framework suggests UI design. Only registered skills are suggested.
 */
export function suggestSkillProfile(repositories: { id: string; name: string; profile?: RepositoryProfile }[], lookup: Lookup): ProfileSuggestion {
  const reasons: ProfileSuggestion["reasons"] = [];
  const add = (skill: string, repo: { id: string; name: string }, why: string, path?: string) => {
    if (lookup(skill) && !reasons.some(r => r.skill === skill && r.repositoryId === repo.id)) reasons.push({ skill, repositoryId: repo.id, repository: repo.name, why, ...(path && { path }) });
  };
  for (const repo of repositories) {
    const profile = repo.profile;
    if (!profile) continue;
    const database = profile.facts.find(f => f.capability.startsWith("database."));
    if (database) {
      const why = database.note ? `${database.note} (${database.capability})` : `uses ${database.capability}`;
      add("database.schema.design", repo, why, database.source.path);
      add("database.migration", repo, why, database.source.path);
    }
    const ui = profile.frameworks.find(f => ["React", "Next.js", "Vue", "Angular"].includes(f));
    if (ui) add("ui.design", repo, `uses ${ui}`);
    const playwright = profile.facts.find(f => f.capability === "testing.playwright");
    if (playwright) add("testing.browser", repo, "Playwright is a dependency", playwright.source.path);
  }
  const order = ["database.schema.design", "database.migration", "ui.design", "testing.browser"];
  const entries = order.filter(skill => reasons.some(r => r.skill === skill)).map(skill => ({ skill }));
  return { entries, reasons: reasons.sort((a, b) => order.indexOf(a.skill) - order.indexOf(b.skill)) };
}

// ───────── planning ─────────

export interface ProfileApplied { added: string[]; skipped: { skill: string; reason: string }[] }

/**
 * Locks a profile's skills into a change step, after the skills planning already chose, in profile order. A skill the step
 * already has is skipped (the workflow or a domain skill already brought it); a skill no longer registered is skipped with
 * the reason, so a stale profile never stops planning. A bundled skill starts with the profile's binding policy, if any.
 */
export function applySkillProfile(wp: WorkPackage, entries: SkillProfileEntry[], origin: Omit<ProfileSkillOrigin, "skill">, lookup: Lookup,
  lock: (skill: SkillSpec) => SkillLockEntry = s => lockEntry(s)): ProfileApplied {
  const result: ProfileApplied = { added: [], skipped: [] };
  for (const entry of entries) {
    const skill = lookup(entry.skill);
    if (!skill) { result.skipped.push({ skill: entry.skill, reason: "no longer a registered skill" }); continue; }
    if (skill.workflow) { result.skipped.push({ skill: entry.skill, reason: "a workflow skill" }); continue; }
    if (wp.spec.skills.includes(skill.id)) { result.skipped.push({ skill: entry.skill, reason: "already part of this step" }); continue; }
    const locked = lock(skill);
    if (entry.bindingPolicy && locked.bundleDigest) locked.bindingPolicy = entry.bindingPolicy;
    wp.spec.skills = [...wp.spec.skills, skill.id];
    wp.spec.skillLock = [...wp.spec.skillLock ?? [], locked];
    wp.spec.profileSkills = [...wp.spec.profileSkills ?? [], { skill: skill.id, ...origin }];
    result.added.push(skill.id);
  }
  return result;
}

/**
 * Applies each change step's effective profile: its repository's, else its project's. Report steps (review, audit) and the
 * demo playbook are left as they are: a profile carries procedures for changing code, and a read-only step changes none.
 */
export function applySkillProfiles(packages: WorkPackage[], effective: (repositoryId: string) => EffectiveSetting<SkillProfileEntry[] | null | undefined>, lookup: Lookup,
  lock?: (skill: SkillSpec) => SkillLockEntry): Record<string, ProfileApplied> {
  const out: Record<string, ProfileApplied> = {};
  for (const wp of packages) {
    if (wp.spec.output === "report" || wp.spec.workflow === "demo" || !wp.spec.skillLock) continue;
    const repositoryId = wp.spec.repositories[0]?.id;
    if (!repositoryId) continue;
    const setting = effective(repositoryId);
    if (!setting.value?.length || (setting.source !== "repository" && setting.source !== "project")) continue;
    out[wp.metadata.id] = applySkillProfile(wp, setting.value, { source: setting.source, sourceId: setting.sourceId ?? repositoryId, revision: setting.revision }, lookup, lock);
  }
  return out;
}

/**
 * An approver's change to a step's profile skills before approval: `order` lists the profile skills to keep, in their new
 * order. Skills that did not come from the profile keep their place in front; a dropped profile skill leaves `skills`,
 * `skillLock` and `profileSkills` together, so its requirements no longer shape the environment.
 */
export function reorderProfileSkills(wp: WorkPackage, order: unknown): { kept: string[]; dropped: string[] } {
  const current = (wp.spec.profileSkills ?? []).map(o => o.skill);
  if (!Array.isArray(order) || order.some(id => typeof id !== "string")) throw new Error("skills is the list of profile skills to keep, in order");
  const unknown = (order as string[]).filter(id => !current.includes(id));
  if (unknown.length) throw new Error(`${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} not a profile skill of ${wp.metadata.id}`);
  if (new Set(order).size !== order.length) throw new Error("a skill is listed twice");
  const keep = order as string[];
  const dropped = current.filter(id => !keep.includes(id));
  const fromProfile = new Set(current);
  const rank = (id: string) => keep.indexOf(id);
  wp.spec.skills = [...wp.spec.skills.filter(id => !fromProfile.has(id)), ...keep];
  const locks = wp.spec.skillLock ?? [];
  wp.spec.skillLock = [...locks.filter(e => !fromProfile.has(e.id)), ...keep.map(id => locks.find(e => e.id === id)!)];
  const origins = wp.spec.profileSkills ?? [];
  wp.spec.profileSkills = [...origins.filter(o => keep.includes(o.skill))].sort((a, b) => rank(a.skill) - rank(b.skill));
  return { kept: keep, dropped };
}
