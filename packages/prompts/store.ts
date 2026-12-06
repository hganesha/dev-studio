import type { PostgresPersistence } from "../persistence/postgres.ts";
import { existsSync, readFileSync } from "node:fs";
import { writeJsonAtomic } from "../common/fsutil.ts";
import { nowIso } from "../common/canonical.ts";
import { PROMPT_IDS, PROMPT_VIEWS, promptRegistry, refOf, type PromptId, type PromptParams, type PromptRegistry, type PromptResolver, type ResolvedPrompt } from "./registry.ts";
import { partialNames, renderTemplate } from "./render.ts";
import { samplesFor } from "./samples.ts";
import { exportSeed } from "./export.ts";
import { templateProblems, VIEW_VARIABLES } from "./variables.ts";

/**
 * The prompt overlay (docs/prompt-plan.md §3.3): revisions saved in the Studio, which revision is active, named variants and
 * an audit trail, in one JSON file in the data directory (.devstudio-data/prompts.json), next to the registry overlay.
 *
 * Revisions are immutable and saving always appends. Saving does not activate; activating revision 0 reverts to the seed,
 * so history is never lost. Every write needs a person: agents and runners may read prompts but never change them.
 */

export interface PromptRevision {
  promptId: string;
  /** 0 is the seed in git */
  revision: number;
  body: string;
  params: PromptParams;
  digest: string;
  /** revision this one was edited from */
  basedOn: number;
  note: string;
  author: string;
  createdAt: string;
  /** version of the seed when this revision was saved; a newer seed makes it stale */
  seedVersion: string;
}
export interface PromptAuditEntry {
  at: string; promptId: string; action: "save" | "activate" | "revert" | "variant" | "export"; revision: number; actor: string; variant?: string;
}
export interface PromptState {
  revisions: Record<string, PromptRevision[]>;
  active: Record<string, number>;
  variants: Record<string, Record<string, number>>;
  audit: PromptAuditEntry[];
}
export interface PromptActor { type: "human" | "agent" | "system"; identity: string }

/** Thrown when someone other than a person tries to change a prompt. */
export class PromptPermissionError extends Error {}
/** Thrown when a save fails validation; `problems` lists every reason. */
export class PromptValidationError extends Error {
  constructor(readonly problems: string[]) { super(`the template was not saved: ${problems.join("; ")}`); }
}

export const PROMPT_LIMITS = { bodyBytes: 32 * 1024, renderedBytes: 64 * 1024, noteChars: 500, variants: 20 };
/** Bounds for tunable numbers (§3.6). The package count is not a parameter: MAX_PACKAGES stays in code because validation enforces it. */
export const PARAM_BOUNDS: Record<string, { min: number; max: number }> = {
  pathLimitSingle: { min: 1, max: 1000 },
  pathLimitMulti: { min: 1, max: 1000 },
};
const VARIANT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** Where each prompt is used, for the Studio's list. */
export const PROMPT_USE: Record<PromptId, "Planning" | "Dispatch" | "Harness"> = {
  "planning.decompose": "Planning", "planning.package-objective": "Planning",
  "dispatch.task-brief": "Dispatch", "dispatch.services-note": "Dispatch", "dispatch.retry-note": "Dispatch",
  "dispatch.launch-wrapper": "Harness", "dispatch.codex-report-suffix": "Harness",
};

const isPromptId = (id: string): id is PromptId => (PROMPT_IDS as string[]).includes(id);
export function assertPromptId(id: string): PromptId {
  if (!isPromptId(id)) throw new Error(`unknown prompt ${id}`);
  return id;
}

/**
 * Every reason a template body and params cannot be saved (§3.6): it must parse, name only its view's variables and existing
 * partials, include its required partials, keep params within bounds, and render every sample context within the size
 * limit. A planning template must still contain the output contract exactly as the reply parser expects it.
 */
export function validateTemplate(registry: PromptRegistry, id: PromptId, body: unknown, params: unknown): string[] {
  const seed = registry.prompt(id);
  if (typeof body !== "string" || !body.trim()) return ["the body is empty"];
  const problems: string[] = [];
  if (Buffer.byteLength(body) > PROMPT_LIMITS.bodyBytes) problems.push(`the body is larger than ${PROMPT_LIMITS.bodyBytes / 1024} KiB`);
  if (!params || typeof params !== "object" || Array.isArray(params)) problems.push("params must map names to values");
  const values = (params && typeof params === "object" && !Array.isArray(params) ? params : {}) as Record<string, unknown>;
  for (const name of Object.keys(seed.params)) if (!(name in values)) problems.push(`param ${name} is missing`);
  for (const [name, value] of Object.entries(values)) {
    if (!(name in seed.params)) { problems.push(`unknown param ${name}`); continue; }
    const bounds = PARAM_BOUNDS[name];
    if (typeof value !== typeof seed.params[name]) problems.push(`param ${name} must be a ${typeof seed.params[name]}`);
    else if (bounds && (!Number.isInteger(value) || (value as number) < bounds.min || (value as number) > bounds.max)) {
      problems.push(`param ${name} must be a whole number from ${bounds.min} to ${bounds.max}`);
    }
  }
  const partials = registry.partials();
  const used = partialNames(body);
  for (const partial of seed.requiredPartials) if (!used.includes(partial)) problems.push(`the body must include the locked partial {{> ${partial}}}`);
  problems.push(...templateProblems(body, seed.view as keyof typeof VIEW_VARIABLES, partials));
  if (problems.length) return problems;
  const contract = registry.partial("planning.output-contract")!;
  for (const sample of samplesFor(id)) {
    try {
      const view = sample.view(values as PromptParams);
      const text = renderTemplate(body, view, partials);
      if (Buffer.byteLength(text) > PROMPT_LIMITS.renderedBytes) problems.push(`sample "${sample.name}" renders to more than ${PROMPT_LIMITS.renderedBytes / 1024} KiB`);
      if (id === "planning.decompose" && !text.includes(renderTemplate(contract.body, view, partials))) {
        problems.push(`sample "${sample.name}" does not contain the output contract exactly`);
      }
    } catch (error) {
      problems.push(`sample "${sample.name}" does not render: ${(error as Error).message}`);
    }
  }
  return problems;
}

/** The overlay store. It resolves revisions for rendering (PromptResolver) and records every change. */
export class PromptStore implements PromptResolver {
  constructor(readonly file: string, readonly registry: PromptRegistry = promptRegistry(), private database?: PostgresPersistence) {}

  private persist(state: PromptState) {
    if (this.database) this.database.savePrompts(state);
    else writeJsonAtomic(this.file, state);
  }

  partials() { return this.registry.partials(); }

  private read(): PromptState {
    const empty: PromptState = { revisions: {}, active: {}, variants: {}, audit: [] };
    if (this.database) return { ...empty, ...this.database.readPrompts() };
    if (!existsSync(this.file)) return empty;
    const state = JSON.parse(readFileSync(this.file, "utf8")) as Partial<PromptState>; // a corrupt overlay is an error, never a silent revert
    return { ...empty, ...state };
  }

  /** The seed as revision 0. */
  private seedRevision(id: PromptId): PromptRevision {
    const seed = this.registry.prompt(id);
    return { promptId: id, revision: 0, body: seed.body, params: seed.params, digest: this.registry.digest(seed.body, seed.params),
      basedOn: 0, note: `seed ${seed.version} (${seed.source})`, author: "git", createdAt: "", seedVersion: seed.version };
  }

  /** Every revision of a prompt, the seed first. */
  revisions(id: PromptId): PromptRevision[] { return [this.seedRevision(id), ...this.read().revisions[id] ?? []]; }
  revision(id: PromptId, revision: number): PromptRevision | undefined { return this.revisions(id).find(r => r.revision === revision); }
  activeRevision(id: PromptId): number { return this.read().active[id] ?? 0; }

  resolve(id: PromptId, pin?: number): ResolvedPrompt {
    const wanted = pin ?? this.activeRevision(id);
    const found = this.revision(id, wanted);
    if (!found) throw new Error(`${id} has no revision ${wanted}`);
    return { id, revision: found.revision, digest: found.digest, body: found.body, params: found.params, version: found.seedVersion };
  }

  /** Resolves a revision number or a variant name; undefined means the active revision. */
  pick(id: PromptId, which?: number | string): ResolvedPrompt {
    if (typeof which === "string") {
      const revision = this.read().variants[id]?.[which];
      if (revision === undefined) throw new Error(`${id} has no variant "${which}"`);
      return this.resolve(id, revision);
    }
    return this.resolve(id, which);
  }

  /**
   * An unsaved draft, ready to render or to trial. It must pass the same checks as a save, so a trial never sends a prompt
   * that drops the output contract or a safety rule. Its revision is -1: it is not in the overlay.
   */
  draft(id: PromptId, body: unknown, params?: unknown): ResolvedPrompt {
    const values = params ?? this.resolve(id).params;
    const problems = validateTemplate(this.registry, id, body, values);
    if (problems.length) throw new PromptValidationError(problems);
    return { id, revision: -1, digest: this.registry.digest(body as string, values as PromptParams), body: body as string, params: values as PromptParams,
      version: this.registry.prompt(id).version };
  }

  private human(actor: PromptActor) {
    if (actor?.type !== "human" || typeof actor.identity !== "string" || !actor.identity.trim()) {
      throw new PromptPermissionError("Prompts are changed by people. Agents and runners may read prompts but not change them.");
    }
    return actor.identity;
  }

  /** Saves a new revision after validation. It does not become active. */
  save(id: PromptId, input: { body: unknown; params?: unknown; note: unknown; basedOn?: unknown }, actor: PromptActor): PromptRevision {
    const author = this.human(actor);
    const state = this.read();
    const existing = state.revisions[id] ?? [];
    const problems: string[] = [];
    if (typeof input.note !== "string" || !input.note.trim()) problems.push("a note saying what changed is required");
    else if (input.note.length > PROMPT_LIMITS.noteChars) problems.push(`the note is longer than ${PROMPT_LIMITS.noteChars} characters`);
    const basedOn = input.basedOn ?? this.activeRevision(id);
    if (!Number.isInteger(basedOn) || !this.revision(id, basedOn as number)) problems.push(`basedOn must be an existing revision of ${id}`);
    const params = input.params ?? this.registry.prompt(id).params;
    problems.push(...validateTemplate(this.registry, id, input.body, params));
    if (problems.length) throw new PromptValidationError(problems);
    const body = input.body as string;
    const revision: PromptRevision = {
      promptId: id, revision: existing.length + 1, body, params: params as PromptParams, digest: this.registry.digest(body, params as PromptParams),
      basedOn: basedOn as number, note: (input.note as string).trim(), author, createdAt: nowIso(), seedVersion: this.registry.prompt(id).version,
    };
    state.revisions[id] = [...existing, revision];
    state.audit.push({ at: revision.createdAt, promptId: id, action: "save", revision: revision.revision, actor: author });
    this.persist(state);
    return revision;
  }

  /** Makes a revision the one fresh dispatches and plans use. Revision 0 reverts to the seed. */
  activate(id: PromptId, revision: unknown, actor: PromptActor) {
    const author = this.human(actor);
    if (!Number.isInteger(revision) || !this.revision(id, revision as number)) throw new Error(`${id} has no revision ${String(revision)}`);
    const state = this.read();
    state.active[id] = revision as number;
    if (revision === 0) delete state.active[id];
    state.audit.push({ at: nowIso(), promptId: id, action: revision === 0 ? "revert" : "activate", revision: revision as number, actor: author });
    this.persist(state);
    return this.detail(id);
  }

  /** Names a revision for trials and comparison; a null revision removes the name. */
  setVariant(id: PromptId, name: string, revision: unknown, actor: PromptActor) {
    const author = this.human(actor);
    if (!VARIANT_NAME.test(name)) throw new Error("a variant name is 1 to 40 lowercase letters, digits and dashes");
    const state = this.read();
    const variants = state.variants[id] ??= {};
    if (revision === null) delete variants[name];
    else {
      if (!Number.isInteger(revision) || !this.revision(id, revision as number)) throw new Error(`${id} has no revision ${String(revision)}`);
      if (!(name in variants) && Object.keys(variants).length >= PROMPT_LIMITS.variants) throw new Error(`a prompt has at most ${PROMPT_LIMITS.variants} variants`);
      variants[name] = revision as number;
    }
    state.audit.push({ at: nowIso(), promptId: id, action: "variant", revision: revision === null ? -1 : revision as number, actor: author, variant: name });
    this.persist(state);
    return { ...variants };
  }

  /** Writes a saved revision back as the git seed, for a pull request (docs/prompt-plan.md §7 Q1). Needs a person. */
  exportAsSeed(id: PromptId, revision: unknown, actor: PromptActor, dir?: string) {
    const author = this.human(actor);
    const found = Number.isInteger(revision) ? this.revision(id, revision as number) : undefined;
    if (!found) throw new Error(`${id} has no revision ${String(revision)}`);
    if (found.revision === 0) throw new Error("revision 0 is already the seed");
    const written = exportSeed(this.registry, found, dir);
    const state = this.read();
    state.audit.push({ at: nowIso(), promptId: id, action: "export", revision: found.revision, actor: author });
    this.persist(state);
    return written;
  }

  /** One row per prompt for the Studio's list. */
  list() {
    const state = this.read();
    return PROMPT_IDS.map(id => {
      const seed = this.registry.prompt(id);
      const active = state.active[id] ?? 0;
      const current = active ? state.revisions[id]?.find(r => r.revision === active) : undefined;
      return { id, description: seed.description, usedIn: PROMPT_USE[id], view: seed.view, seedVersion: seed.version, source: seed.source,
        active, revisions: (state.revisions[id]?.length ?? 0) + 1, modified: active > 0, stale: !!current && current.seedVersion !== seed.version,
        variants: state.variants[id] ?? {} };
    });
  }

  /** Everything the editor needs about one prompt. */
  detail(id: PromptId) {
    const state = this.read();
    const seed = this.registry.prompt(id);
    const active = state.active[id] ?? 0;
    const revisions = this.revisions(id);
    const current = revisions.find(r => r.revision === active)!;
    return {
      id, description: seed.description, usedIn: PROMPT_USE[id], view: seed.view, source: seed.source,
      seed: { version: seed.version, body: seed.body, params: seed.params },
      requiredPartials: seed.requiredPartials,
      partials: Object.fromEntries(partialNames(revisions.map(r => r.body).join("\n")).flatMap(name => {
        const partial = this.registry.partial(name);
        return partial ? [[name, { body: partial.body, description: partial.description, locked: true }]] : [];
      })),
      active, activeRef: refOf(this.resolve(id)), stale: active > 0 && current.seedVersion !== seed.version,
      revisions, variants: state.variants[id] ?? {},
      variables: VIEW_VARIABLES[PROMPT_VIEWS[id]],
      samples: samplesFor(id).map(({ name, label }) => ({ name, label })),
      paramBounds: Object.fromEntries(Object.keys(seed.params).flatMap(name => PARAM_BOUNDS[name] ? [[name, PARAM_BOUNDS[name]]] : [])),
      limits: PROMPT_LIMITS,
      audit: state.audit.filter(entry => entry.promptId === id),
    };
  }
}
