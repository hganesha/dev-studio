import { canonicalCriterion } from "../verification-engine/verify.ts";
import { matchesAny } from "../common/glob.ts";
import { directoryNames } from "../common/names.ts";
import { COMPLEXITY_LEVELS, type PackageComplexity } from "../contracts/index.ts";

/**
 * Validation for a model-proposed decomposition. Everything here is a pure function of the proposal and the file list
 * of the pinned snapshot: no filesystem, no model. A proposal that fails is never shown to the user; the caller falls
 * back to the single-package plan and says why.
 */

export const MAX_PACKAGES = 8;
const MAX_GLOBS = 50;
/** Criteria a proposal may add to a package. Aliases of these (renamed criteria) normalise to them. */
export const PROPOSABLE_CRITERIA = ["no_scope_violations", "tests_pass", "tests_added", "no_secrets_added", "contracts_untouched"] as const;
/** Platform-owned paths no package may write, whatever the model says. */
const RESERVED_ROOTS = new Set([".git", ".devstudio"]);
/** A new-path glob may introduce at most this many path segments below a directory that already exists. */
const MAX_NEW_SEGMENTS = 2;

export interface ProposedPackage {
  id: string;
  /** Repository id. Set only for a multi-repository proposal; a single-repository proposal leaves it unset. */
  repositoryId?: string;
  /** Every repository the package changes, primary first. More than one means one step over several repositories: its globs are prefixed with each repository's directory. */
  repositoryIds?: string[];
  title: string;
  objective: string;
  writable: string[];
  protected: string[];
  dependsOn: string[];
  acceptance: string[];
  /** The planner's rating; a package it did not rate gets medium, with a reason saying so. */
  complexity: PackageComplexity;
}
export interface ValidProposal { rationale?: string; packages: ProposedPackage[] }
export type ProposalCheck = { ok: true; proposal: ValidProposal } | { ok: false; reason: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/** Pulls a JSON value out of a model reply: bare JSON, a fenced block, or the outermost braces. Throws when none parses. */
export function parseProposalText(reply: string): unknown {
  const body = reply.trim();
  const candidates = [body];
  const fenced = body.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidates.push(fenced[1].trim());
  const first = body.indexOf("{"), last = body.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(body.slice(first, last + 1));
  for (const candidate of candidates) {
    try { return JSON.parse(candidate); } catch { /* try the next form */ }
  }
  throw new Error("the reply did not contain valid JSON");
}

/** Every directory that contains at least one file in the snapshot. */
function directoriesOf(paths: string[]) {
  const dirs = new Set<string>([""]);
  for (const path of paths) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return dirs;
}

/** Returns a normalised glob or a reason it is unusable. Relative paths only: no `..`, no leading `/`, no drive letters. */
export function checkGlob(raw: unknown): { glob: string } | { reason: string } {
  if (!text(raw)) return { reason: "a scope glob is empty" };
  if (/[\0\n\r\\]/.test(raw)) return { reason: `scope glob "${raw.slice(0, 60)}" contains a control character or backslash` };
  let glob = raw.trim();
  if (glob.startsWith("/") || /^[a-zA-Z]:/.test(glob) || glob.startsWith("~")) return { reason: `scope glob "${glob}" is not relative to the repository` };
  const segments = glob.split("/");
  if (segments.includes("..")) return { reason: `scope glob "${glob}" escapes the repository with ".."` };
  glob = segments.filter(segment => segment !== ".").join("/");
  if (!glob) return { reason: "a scope glob is empty" };
  if (RESERVED_ROOTS.has(glob.split("/")[0])) return { reason: `scope glob "${glob}" targets platform-owned path ${glob.split("/")[0]}` };
  return { glob };
}

/**
 * A writable glob must be about this repository: it matches an existing path, or it is a clearly new path, meaning it
 * starts with literal directory names and adds no more than two new segments below a directory that already exists
 * (`src/cli/index.ts` beside `src/`). A hallucinated deep path matches neither and is rejected.
 */
export function globFitsSnapshot(glob: string, paths: string[], dirs = directoriesOf(paths)): boolean {
  if (matchesAny(glob, paths)) return true;
  const segments = glob.split("/");
  const wildcard = segments.findIndex(segment => /[*?]/.test(segment));
  const literal = wildcard < 0 ? segments : segments.slice(0, wildcard);
  if (!literal.length) return false;
  let existing = 0;
  while (existing < literal.length - (wildcard < 0 ? 1 : 0) && dirs.has(literal.slice(0, existing + 1).join("/"))) existing++;
  const novel = literal.length - existing;
  return novel <= MAX_NEW_SEGMENTS;
}

function checkGlobList(value: unknown, what: string, paths: string[] | undefined, dirs: Set<string> | undefined): { globs: string[] } | { reason: string } {
  if (!Array.isArray(value)) return { reason: `${what} must be an array of globs` };
  if (value.length > MAX_GLOBS) return { reason: `${what} has more than ${MAX_GLOBS} globs` };
  const globs: string[] = [];
  for (const raw of value) {
    const checked = checkGlob(raw);
    if ("reason" in checked) return checked;
    if (paths && !globFitsSnapshot(checked.glob, paths, dirs)) return { reason: `scope glob "${checked.glob}" matches nothing in the repository and is not a plausible new path` };
    globs.push(checked.glob);
  }
  return { globs: [...new Set(globs)] };
}

/** Globs of a step over several repositories: each starts with one listed repository's directory and, for writable scope, must fit that repository. */
function checkPrefixedGlobList(value: unknown, what: string, listed: (ProposalRepository & { dir: string })[], dirsByRepo: Map<string, Set<string>> | undefined): { globs: string[] } | { reason: string } {
  if (!Array.isArray(value)) return { reason: `${what} must be an array of globs` };
  if (value.length > MAX_GLOBS) return { reason: `${what} has more than ${MAX_GLOBS} globs` };
  const globs: string[] = [];
  for (const raw of value) {
    const checked = checkGlob(raw);
    if ("reason" in checked) return checked;
    const [first, ...rest] = checked.glob.split("/");
    const repo = listed.find(candidate => candidate.dir === first);
    if (!repo || !rest.length) return { reason: `scope glob "${checked.glob}" must start with one of the listed repository directories (${listed.map(r => r.dir).join(", ")}) and a path inside it` };
    const inside = rest.join("/");
    if (dirsByRepo && !globFitsSnapshot(inside, repo.paths, dirsByRepo.get(repo.id))) return { reason: `scope glob "${checked.glob}" matches nothing in ${repo.name} and is not a plausible new path` };
    globs.push(checked.glob);
  }
  return { globs: [...new Set(globs)] };
}

/** One repository of a multi-repository proposal: its id, its display name and every file path in its pinned snapshot. */
export interface ProposalRepository { id: string; name: string; paths: string[]; /** directory in a shared workspace; defaults from the names */ dir?: string }

/**
 * Validates the raw proposal. For one repository, `paths` is every file path in the pinned snapshot (repository-relative,
 * forward slashes). For several, pass `repositories`: each package must name its repository (by name or id) and its scope
 * is checked against that repository's files only; every selected repository must receive at least one package, and a
 * package may depend on a package in another repository. A package may also list several repositories (`repositories`)
 * when it must change them together: its globs then start with each repository's directory (`api/src/health.js`).
 */
export function validateProposal(raw: unknown, ctx: { paths: string[] } | { repositories: ProposalRepository[] }): ProposalCheck {
  const fail = (reason: string): ProposalCheck => ({ ok: false, reason });
  if (!isRecord(raw)) return fail("the proposal is not a JSON object");
  const list = raw.packages;
  if (!Array.isArray(list) || !list.length) return fail("the proposal has no packages");
  if (list.length > MAX_PACKAGES) return fail(`the proposal has ${list.length} packages; the limit is ${MAX_PACKAGES}`);
  const given = "repositories" in ctx && ctx.repositories.length > 1 ? ctx.repositories : undefined;
  const directories = given ? directoryNames(given.map(repo => repo.name)) : [];
  const repositories = given?.map((repo, index) => ({ ...repo, dir: repo.dir ?? directories[index] }));
  const single = "repositories" in ctx ? ctx.repositories[0]?.paths ?? [] : ctx.paths;
  const dirsByRepo = new Map((repositories ?? []).map(repo => [repo.id, directoriesOf(repo.paths)]));
  const dirs = directoriesOf(single);
  const packages: ProposedPackage[] = [];
  const ids = new Set<string>();
  for (const [index, item] of list.entries()) {
    const label = `package ${index + 1}`;
    if (!isRecord(item)) return fail(`${label} is not an object`);
    if (typeof item.id !== "string" || !/^WP-\d{2}$/.test(item.id)) return fail(`${label} has an invalid id (expected WP-01, WP-02, ...)`);
    if (ids.has(item.id)) return fail(`duplicate package id ${item.id}`);
    ids.add(item.id);
    if (!text(item.title)) return fail(`${item.id} has no title`);
    if (!text(item.objective)) return fail(`${item.id} has no objective`);
    let repositoryId: string | undefined;
    let repositoryIds: string[] | undefined;
    let repoPaths = single, repoDirs = dirs;
    let listed: (ProposalRepository & { dir: string })[] = [];
    if (repositories) {
      if (item.repository !== undefined && item.repositories !== undefined) return fail(`${item.id} gives both "repository" and "repositories"`);
      const asked = item.repositories !== undefined ? item.repositories : [item.repository];
      if (!Array.isArray(asked) || !asked.length) return fail(`${item.id} does not say which repository it belongs to`);
      for (const name of asked) {
        const named = typeof name === "string" ? name.trim() : "";
        if (!named) return fail(`${item.id} does not say which repository it belongs to`);
        const matches = repositories.filter(repo => repo.id === named || repo.name === named);
        if (matches.length !== 1) return fail(`${item.id} names ${matches.length ? "an ambiguous" : "an unknown"} repository (${JSON.stringify(named.slice(0, 60))})`);
        if (listed.some(repo => repo.id === matches[0].id)) return fail(`${item.id} lists repository ${matches[0].name} twice`);
        listed.push(matches[0]);
      }
      repositoryIds = listed.map(repo => repo.id);
      repositoryId = repositoryIds[0]; repoPaths = listed[0].paths; repoDirs = dirsByRepo.get(repositoryId)!;
      if (item.repositories !== undefined && listed.length < 2) listed = listed.slice(0, 1); // a list of one is an ordinary single-repository step
      if (listed.length < 2) repositoryIds = [repositoryId];
    }
    const spans = listed.length > 1;
    const writable = spans ? checkPrefixedGlobList(item.writable, `${item.id} writable scope`, listed, dirsByRepo)
      : checkGlobList(item.writable, `${item.id} writable scope`, repoPaths, repoDirs);
    if ("reason" in writable) return fail(writable.reason);
    if (!writable.globs.length) return fail(`${item.id} has an empty writable scope`);
    if (spans) for (const repo of listed) {
      if (!writable.globs.some(glob => glob.startsWith(`${repo.dir}/`))) return fail(`${item.id} lists repository ${repo.name} but has no writable scope in it`);
    }
    const prot = item.protected === undefined ? { globs: [] } : spans
      ? checkPrefixedGlobList(item.protected, `${item.id} protected scope`, listed, undefined) : checkGlobList(item.protected, `${item.id} protected scope`, undefined, undefined);
    if ("reason" in prot) return fail(prot.reason);
    const deps = item.dependsOn ?? [];
    if (!Array.isArray(deps) || deps.some(dep => typeof dep !== "string")) return fail(`${item.id} dependsOn must be an array of package ids`);
    const acceptance: string[] = [];
    for (const name of item.acceptance === undefined ? [] : Array.isArray(item.acceptance) ? item.acceptance : [null]) {
      const canonical = typeof name === "string" ? canonicalCriterion(name) : undefined;
      if (!canonical || !(PROPOSABLE_CRITERIA as readonly string[]).includes(canonical)) return fail(`${item.id} names an unknown acceptance criterion (${JSON.stringify(name)})`);
      if (!acceptance.includes(canonical)) acceptance.push(canonical);
    }
    const complexity = checkComplexity(item.complexity, item.complexityReason);
    if ("reason" in complexity) return fail(`${item.id} ${complexity.reason}`);
    packages.push({ id: item.id, repositoryId, ...(spans && { repositoryIds }), title: item.title.trim(), objective: item.objective.trim(), writable: writable.globs, protected: prot.globs,
      dependsOn: [...new Set(deps as string[])], acceptance, complexity: complexity.value });
  }
  for (const pkg of packages) for (const dep of pkg.dependsOn) {
    if (dep === pkg.id) return fail(`${pkg.id} depends on itself`);
    if (!ids.has(dep)) return fail(`${pkg.id} depends on unknown package ${dep}`);
  }
  for (const repo of repositories ?? []) {
    if (!packages.some(pkg => (pkg.repositoryIds ?? [pkg.repositoryId]).includes(repo.id))) return fail(`no package covers the selected repository ${repo.name}`);
  }
  const cycle = findCycle(packages);
  if (cycle) return fail(`dependency cycle: ${cycle.join(" -> ")}`);
  return { ok: true, proposal: { rationale: text(raw.rationale) ? raw.rationale.trim() : undefined, packages } };
}

const MAX_REASON = 200;

/**
 * A package's complexity rating: low, medium or high (any letter case), with a one-line reason. A missing rating is not an
 * error (older replies and terse models omit it): the package gets medium and says it was not rated. A value outside the
 * three levels is an error, like any other field the reply contract does not allow.
 */
export function checkComplexity(level: unknown, reason: unknown): { value: PackageComplexity } | { reason: string } {
  const why = typeof reason === "string" ? reason.replace(/\s+/g, " ").trim() : "";
  if (reason !== undefined && reason !== null && typeof reason !== "string") return { reason: "has a complexityReason that is not text" };
  if (level === undefined || level === null || level === "") return { value: { level: "medium", reason: "The planner did not rate this step; treated as medium.", source: "planner" } };
  const named = typeof level === "string" ? level.trim().toLowerCase() : "";
  const found = COMPLEXITY_LEVELS.find(l => l === named);
  if (!found) return { reason: `has an unknown complexity (${JSON.stringify(level).slice(0, 40)}; expected low, medium or high)` };
  const clipped = why.length > MAX_REASON ? why.slice(0, MAX_REASON - 1) + "…" : why;
  return { value: { level: found, reason: clipped || `Rated ${found} by the planner.`, source: "planner" } };
}

/** First dependency cycle as a path of ids, or undefined when the graph is acyclic. */
function findCycle(packages: ProposedPackage[]): string[] | undefined {
  const deps = new Map(packages.map(pkg => [pkg.id, pkg.dependsOn]));
  const state = new Map<string, "visiting" | "done">();
  const walk = (id: string, trail: string[]): string[] | undefined => {
    if (state.get(id) === "done") return undefined;
    if (state.get(id) === "visiting") return [...trail.slice(trail.indexOf(id)), id];
    state.set(id, "visiting");
    for (const dep of deps.get(id) ?? []) { const found = walk(dep, [...trail, id]); if (found) return found; }
    state.set(id, "done");
    return undefined;
  };
  for (const pkg of packages) { const found = walk(pkg.id, []); if (found) return found; }
  return undefined;
}
