import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import YAML from "yaml";
import { ROOT } from "../common/fsutil.ts";
import { digestOf } from "../common/canonical.ts";
import type { PromptRef } from "../contracts/index.ts";
import { partialNames } from "./render.ts";

/**
 * The prompt registry: seed templates kept in git under registries/prompts, reviewed like code.
 *
 *   registries/prompts/<id>.md            a template: YAML front matter, then a Mustache body
 *   registries/prompts/partials/<id>.md   a locked partial: text code depends on (reply contracts, safety rules)
 *   registries/prompts/criteria.yaml      one-line meaning of each acceptance criterion
 *
 * `DEVSTUDIO_PROMPTS_DIR=<dir>` replaces seed templates file by file (`<dir>/<id>.md`), for scripts and CI that compare
 * wording without the Studio. Locked partials and criteria.yaml are code-owned and cannot be replaced that way.
 * Revisions saved in the Studio live in an overlay in the data directory (store.ts); this class knows only the seeds.
 */

/** Every template the platform renders, and the view builder that supplies its variables (packages/prompts/views.ts). */
export const PROMPT_VIEWS = {
  "planning.decompose": "planning",
  "planning.package-objective": "packageObjective",
  "dispatch.task-brief": "taskBrief",
  "dispatch.launch-wrapper": "launchWrapper",
  "dispatch.codex-report-suffix": "codexReport",
  "dispatch.services-note": "servicesNote",
  "dispatch.retry-note": "retryNote",
} as const;
export type PromptId = keyof typeof PROMPT_VIEWS;
export const PROMPT_IDS = Object.keys(PROMPT_VIEWS) as PromptId[];

export type PromptParams = Record<string, number | string>;
export interface PromptTemplate {
  id: string;
  version: string;
  description: string;
  /** Mustache body: the text after the front matter, without the file's final newline. */
  body: string;
  /** Repository-relative path of the seed file. */
  source: string;
}
export interface PromptSeed extends PromptTemplate {
  view: string;
  /** Locked partials the body must include. */
  requiredPartials: string[];
  /** Tunable numbers and strings the view builder reads, with their seed values. */
  params: PromptParams;
}
export interface PromptPartial extends PromptTemplate { locked: true }

/** A template ready to render: a seed (revision 0) or a revision saved in the Studio. */
export interface ResolvedPrompt {
  id: PromptId;
  revision: number;
  /** digest of the body, the params and the partials it includes */
  digest: string;
  body: string;
  params: PromptParams;
  /** version of the seed it is, or was based on */
  version: string;
}
/** Picks the revision of a template a render uses. `pin` is an exact revision number; without it, the active one. */
export interface PromptResolver {
  resolve(id: PromptId, pin?: number): ResolvedPrompt;
  /** Locked partial bodies by id; code-owned, so the same for every revision. */
  partials(): Record<string, string>;
}
export const refOf = (p: ResolvedPrompt): PromptRef => ({ id: p.id, revision: p.revision, digest: p.digest });

const FRONT_MATTER = /^---\n([\s\S]*?)\n---\n?/;

function parseFile(file: string): { meta: Record<string, unknown>; body: string; source: string } {
  const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  const source = file.startsWith(ROOT) ? file.slice(ROOT.length + 1) : file;
  const match = text.match(FRONT_MATTER);
  if (!match) throw new Error(`${source}: a prompt file starts with YAML front matter between --- lines`);
  const meta = YAML.parse(match[1]) ?? {};
  if (typeof meta !== "object" || Array.isArray(meta)) throw new Error(`${source}: the front matter is not a mapping`);
  const body = text.slice(match[0].length).replace(/\n$/, "");
  return { meta, body, source };
}

const text = (meta: Record<string, unknown>, key: string, source: string) => {
  const value = meta[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${source}: front matter needs "${key}"`);
  return value;
};

export class PromptRegistry implements PromptResolver {
  private seeds = new Map<string, PromptSeed>();
  private partialMap = new Map<string, PromptPartial>();
  private criteriaHelp: Record<string, string> = {};

  constructor(readonly dir = resolve(ROOT, "registries/prompts"), readonly overrideDir = process.env.DEVSTUDIO_PROMPTS_DIR || undefined) { this.load(); }

  private load() {
    const partialDir = join(this.dir, "partials");
    for (const name of existsSync(partialDir) ? readdirSync(partialDir).filter(f => f.endsWith(".md")).sort() : []) {
      const { meta, body, source } = parseFile(join(partialDir, name));
      const id = text(meta, "id", source);
      if (id !== basename(name, ".md")) throw new Error(`${source}: id ${id} does not match the file name`);
      if (meta.locked !== true) throw new Error(`${source}: partials are locked; set locked: true`);
      this.partialMap.set(id, { id, version: text(meta, "version", source), description: text(meta, "description", source), body, source, locked: true });
    }
    const files = new Map(readdirSync(this.dir).filter(f => f.endsWith(".md")).map(name => [name, join(this.dir, name)]));
    if (this.overrideDir) {
      if (!existsSync(this.overrideDir)) throw new Error(`DEVSTUDIO_PROMPTS_DIR ${this.overrideDir} does not exist`);
      for (const name of readdirSync(this.overrideDir).filter(f => f.endsWith(".md"))) {
        if (!files.has(name)) throw new Error(`DEVSTUDIO_PROMPTS_DIR: ${name} does not replace a seed template`);
        files.set(name, join(this.overrideDir, name));
      }
    }
    for (const [name, file] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
      const { meta, body, source } = parseFile(file);
      const id = text(meta, "id", source);
      if (id !== basename(name, ".md")) throw new Error(`${source}: id ${id} does not match the file name`);
      const view = text(meta, "view", source);
      const expected = PROMPT_VIEWS[id as PromptId];
      if (!expected) throw new Error(`${source}: ${id} is not a prompt the platform renders`);
      if (view !== expected) throw new Error(`${source}: ${id} is rendered from the ${expected} view, not ${view}`);
      const requiredPartials = meta.requiredPartials ?? [];
      if (!Array.isArray(requiredPartials) || requiredPartials.some(p => typeof p !== "string")) throw new Error(`${source}: requiredPartials is a list of partial ids`);
      const params = meta.params ?? {};
      if (typeof params !== "object" || Array.isArray(params) || Object.values(params).some(v => typeof v !== "number" && typeof v !== "string")) {
        throw new Error(`${source}: params maps names to numbers or strings`);
      }
      const used = partialNames(body);
      for (const partial of requiredPartials as string[]) {
        if (!this.partialMap.has(partial)) throw new Error(`${source}: required partial ${partial} does not exist`);
        if (!used.includes(partial)) throw new Error(`${source}: the body must include {{> ${partial}}}`);
      }
      for (const partial of used) if (!this.partialMap.has(partial)) throw new Error(`${source}: unknown partial ${partial}`);
      this.seeds.set(id, { id, version: text(meta, "version", source), description: text(meta, "description", source), view, requiredPartials: requiredPartials as string[],
        params: params as PromptParams, body, source });
    }
    for (const id of PROMPT_IDS) if (!this.seeds.has(id)) throw new Error(`registries/prompts has no seed for ${id}`);
    const criteriaFile = join(this.dir, "criteria.yaml");
    const criteria = existsSync(criteriaFile) ? YAML.parse(readFileSync(criteriaFile, "utf8")) ?? {} : {};
    if (typeof criteria !== "object" || Array.isArray(criteria) || Object.values(criteria).some(v => typeof v !== "string")) {
      throw new Error("registries/prompts/criteria.yaml maps criterion names to one line of text");
    }
    this.criteriaHelp = criteria;
  }

  /** Digest of a template: its body, its params and the bodies of the partials it includes (docs/prompt-plan.md §3.3). */
  digest(body: string, params: PromptParams): string {
    const used = new Set<string>(), queue = partialNames(body);
    while (queue.length) {
      const name = queue.shift()!;
      const partial = this.partialMap.get(name);
      if (used.has(name) || !partial) continue;
      used.add(name); queue.push(...partialNames(partial.body));
    }
    return digestOf({ body, params, partials: Object.fromEntries([...used].sort().map(name => [name, this.partialMap.get(name)!.body])) });
  }

  /** The seed as revision 0. Seeds take no pin: any other revision lives in the overlay (PromptStore). */
  resolve(id: PromptId, pin?: number): ResolvedPrompt {
    if (pin !== undefined && pin !== 0) throw new Error(`${id} revision ${pin} needs the prompt overlay; only the seed (revision 0) is available here`);
    const seed = this.prompt(id);
    return { id, revision: 0, digest: this.digest(seed.body, seed.params), body: seed.body, params: seed.params, version: seed.version };
  }

  prompt(id: PromptId): PromptSeed {
    const seed = this.seeds.get(id);
    if (!seed) throw new Error(`unknown prompt ${id}`);
    return seed;
  }
  list(): PromptSeed[] { return [...this.seeds.values()]; }
  partial(id: string): PromptPartial | undefined { return this.partialMap.get(id); }
  /** Partial bodies by id, as the renderer takes them. */
  partials(): Record<string, string> { return Object.fromEntries([...this.partialMap].map(([id, p]) => [id, p.body])); }
  /** One-line meaning of a canonical criterion name, from criteria.yaml. */
  criterionHelp(name: string): string | undefined { return Object.hasOwn(this.criteriaHelp, name) ? this.criteriaHelp[name] : undefined; }
}

let shared: PromptRegistry | undefined;
/** The registry over the seeds in git, loaded on first use. */
export const promptRegistry = () => shared ??= new PromptRegistry();
