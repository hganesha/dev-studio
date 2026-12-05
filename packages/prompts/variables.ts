import Mustache from "mustache";
import type { PROMPT_VIEWS } from "./registry.ts";
import { expandPartials } from "./render.ts";

/**
 * The variables each view builder supplies (packages/prompts/views.ts), documented for the Studio's variable panel and used
 * to check a template on save: every tag must name one of these, so a typo cannot silently render as an empty string.
 *
 * Types: text and number print; flag is true or false; list repeats its section per item (items are `fields`, or `{{.}}`
 * when the list holds plain strings); section is an optional block, an object or null.
 */
export interface PromptVariable {
  name: string;
  type: "text" | "number" | "flag" | "list" | "section";
  description: string;
  fields?: PromptVariable[];
}
type View = typeof PROMPT_VIEWS[keyof typeof PROMPT_VIEWS];

const v = (name: string, type: PromptVariable["type"], description: string, fields?: PromptVariable[]): PromptVariable =>
  ({ name, type, description, ...(fields && { fields }) });
const items = (description: string, fields?: PromptVariable[]) => v("items", "list", description, fields);

export const VIEW_VARIABLES: Record<View, PromptVariable[]> = {
  planning: [
    v("title", "text", "Request title"),
    v("objective", "text", "Request text"),
    v("workflow", "text", "Workflow name, for example feature or fix"),
    v("many", "flag", "The request covers several repositories in one checkout"),
    v("verifyCommand", "text", "The one repository's verification command; empty with several repositories"),
    v("repositories", "list", "Each repository with its file listing", [
      v("name", "text", "Repository name"),
      v("directory", "text", "Its directory in a multi-repository checkout"),
      v("verifyCommand", "text", "Its verification command, if any"),
      v("total", "number", "Number of files"),
      v("shown", "number", "Number of files listed (at most pathLimitSingle or pathLimitMulti)"),
      v("truncated", "flag", "Not every file is listed"),
      v("paths", "list", "Listed file paths; use {{.}}"),
    ]),
    v("maxPackages", "number", "Most packages a proposal may have (fixed in code)"),
    v("acceptanceNames", "text", "Acceptance criteria a proposal may name, comma separated"),
  ],
  packageObjective: [
    v("objective", "text", "Objective the planner proposed for this package"),
    v("request", "text", "The whole request"),
  ],
  taskBrief: [
    v("id", "text", "Work package id"),
    v("revision", "number", "Work package revision"),
    v("title", "text", "Work package title"),
    v("objective", "text", "Work package objective"),
    v("sources", "list", "Each source repository", [v("branch", "text", "Selected branch"), v("folder", "text", "Selected folder")]),
    v("workspaceLayout", "section", "Present when the workspace holds several repositories", [
      items("Each directory", [v("dir", "text", "Directory"), v("repository", "text", "Repository name"), v("writable", "flag", "The agent may change it")]),
    ]),
    v("publish", "section", "Present when the repository is published as a package after delivery", [v("registry", "text", "Package registry URL")]),
    v("writableGlobs", "list", "Writable globs; use {{.}}"),
    v("protectedGlobs", "list", "Protected globs; use {{.}}"),
    v("procedures", "section", "Approved skill procedures", [
      items("Each procedure", [v("id", "text", "Skill id"), v("version", "text", "Skill version"), v("digest", "text", "Skill digest"),
        v("steps", "list", "Numbered steps", [v("number", "number", "Step number"), v("text", "text", "Step text")])]),
    ]),
    v("dependencyInputs", "section", "Inputs from packages this one depends on", [
      items("Each input", [v("package", "text", "Package id"), v("condition", "text", "Dependency condition"), v("commit", "text", "Commit"),
        v("contract", "text", "Contract path"), v("digest", "text", "Contract digest"), v("evidenceFile", "text", "Evidence file under .devstudio")]),
      v("upstream", "section", "Inputs done in a different repository", [
        items("Each upstream package", [v("package", "text", "Package id"), v("repository", "text", "Repository"), v("title", "text", "Title"),
          v("changedFiles", "text", "Changed files, comma separated"),
          v("published", "section", "The package version it published", [v("name", "text", "Package name"), v("version", "text", "Version"), v("registry", "text", "Registry")])]),
      ]),
    ]),
    v("codingStandards", "section", "Repository instruction files", [items("Each file; use {{.}}")]),
    v("repositoryKnowledge", "flag", "Pinned repository knowledge is in .devstudio/repository-knowledge.json"),
    v("acceptanceCriteria", "list", "Each criterion with its meaning; use {{.}}"),
    v("regression", "section", "Fix workflow with a regression probe", [v("probe", "text", "Regression command"),
      v("expectedFailure", "text", "Expected baseline output"), v("testFiles", "text", "Approved test paths, comma separated")]),
    v("verifierInputs", "text", "Approved checks as JSON, for workflows whose verifier reads them"),
    v("audit", "flag", "Audit workflow"),
    v("report", "flag", "The deliverable is a findings report"),
    v("replyDelivery", "flag", "The report goes in the final reply instead of .devstudio/findings.json"),
    v("verifyCommand", "text", "Verification command"),
    v("preview", "section", "UI preview", [v("path", "text", "HTML path"), v("build", "text", "Preview build command")]),
    v("steering", "section", "User instructions for this attempt", [items("Each instruction; use {{.}}")]),
    v("priorCheckpointRef", "text", "Checkpoint this attempt continues from"),
    v("retryNote", "text", "dispatch.retry-note, rendered, when the attempt follows a failure on scope or acceptance"),
  ],
  launchWrapper: [v("brief", "text", "The task brief, as in TASK.md")],
  codexReport: [v("prompt", "text", "The launch prompt")],
  servicesNote: [
    v("services", "section", "Isolated services bound for the run", [
      items("Each service", [v("name", "text", "Service name"), v("endpoint", "text", "Host and port"), v("prefix", "text", "Environment variable prefix")]),
    ]),
  ],
  retryNote: [
    v("attempt", "number", "Number of the attempt that failed"),
    v("rationale", "text", "Why it failed, as the failure classification recorded it"),
    v("scope", "flag", "It changed files outside its scope"),
    v("implementation", "flag", "Its changes did not pass the acceptance checks"),
    v("outsideScope", "section", "Files outside the scope", [items("Each file with why; use {{.}}")]),
    v("failedChecks", "section", "Acceptance checks that failed", [items("Each check with its detail; use {{.}}")]),
  ],
};

type Token = [string, string, number, number, Token[]?];

/**
 * Problems with a template body: it does not parse, a tag names a variable its view does not supply, or it includes a
 * partial that does not exist. Mustache looks names up through every enclosing section, so a name is known when any
 * enclosing scope supplies it.
 */
export function templateProblems(body: string, view: View, partials: Record<string, string>): string[] {
  let tokens: Token[];
  try { tokens = Mustache.parse(expandPartials(body, partials)) as Token[]; }
  catch (error) { return [`does not parse: ${(error as Error).message}`]; }
  const problems = new Set<string>();
  const walk = (list: Token[], scopes: PromptVariable[][]) => {
    for (const [type, name, , , children] of list) {
      if (type === "text" || type === "!" || type === "=") continue;
      if (type === ">") { if (partials[name] === undefined) problems.add(`unknown partial "${name}"`); continue; }
      let found: PromptVariable | undefined;
      if (name === ".") {
        if (scopes.length < 2) problems.add(`{{.}} is only meaningful inside a list`);
      } else {
        const head = name.split(".")[0];
        for (const scope of [...scopes].reverse()) { found = scope.find(variable => variable.name === head); if (found) break; }
        if (!found) problems.add(`unknown variable "${name}"`);
      }
      if ((type === "#" || type === "^") && children) walk(children, [...scopes, found?.fields ?? []]);
    }
  };
  walk(tokens, [VIEW_VARIABLES[view]]);
  return [...problems];
}
