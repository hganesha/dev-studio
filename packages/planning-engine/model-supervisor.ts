import type { ExecutionPlan, HarnessCapabilities, HarnessId, PlanPlannerRoute, PromptRef, RepositorySnapshot, Workflow, WorkPackage } from "../contracts/index.ts";
import { checkedGit } from "../common/fsutil.ts";
import { detectScopeConflicts, layerPlan } from "../dependency-scheduler/scheduler.ts";
import type { PiSupervisor } from "./supervisor.ts";
import { MAX_PACKAGES, parseProposalText, validateProposal, type ProposedPackage } from "./plan-validation.ts";
import { exportNames, PlanRouteError, type PlanProposer } from "./plan-proposer.ts";
import { directoryNames } from "../common/names.ts";
import { compositeCommand } from "../workspace-manager/composite.ts";
import { promptRegistry, refOf, renderPackageObjective, renderPlanningPrompt, type PlanningInput, type PromptResolver, type ResolvedPrompt } from "../prompts/index.ts";

/** Only workflows that produce changes may be split; review, audit and demo plans are never decomposed. */
export const DECOMPOSABLE: readonly Workflow[] = ["feature", "fix", "bootstrap", "modernization", "performance", "migration", "conversion"];
const DEFAULT_TIMEOUT_MS = 300_000;
/** How long the planner waits for a model: DEVSTUDIO_PLANNER_TIMEOUT_MS, five minutes by default. */
export const plannerTimeoutMs = () => Number(process.env.DEVSTUDIO_PLANNER_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;

type PlanOutput = Awaited<ReturnType<PiSupervisor["plan"]>>;
/**
 * What to plan. `planning` picks the planning prompt: a saved revision or variant chosen on Analyse & plan (recorded on
 * the plan), or a draft in a trial. Without it the active revision is used.
 */
export type PlanInput = Parameters<PiSupervisor["plan"]>[0] & { planning?: { prompt: ResolvedPrompt; variant?: string } };

/** What the planner was asked and answered, kept with the plan whether or not the proposal was used. */
interface PlanningRecord { prompt?: string; reply?: string; promptRefs: PromptRef[]; via?: string; rejected?: string; route?: PlanPlannerRoute /* wave3-B3 */ }

/**
 * The outcome of a planning trial (docs/prompt-plan.md §4.3): what was sent, what came back, whether the reply passed
 * validation and, if it did, the packages and layers it would make. Nothing of it is stored as a plan.
 */
export interface PlanningTrial {
  ok: boolean;
  /** why there are no packages: the reply was rejected, the model failed, or this request is not split into steps */
  reason?: string;
  /** "rejected" when validateProposal refused the reply; "model" when no usable reply came back; "not-split" before any prompt */
  failure?: "rejected" | "model" | "not-split";
  prompt: string | null;
  reply: string | null;
  via: string | null;
  promptRef: PromptRef | null;
  packages: WorkPackage[];
  layers: string[][];
  decisions: string[];
  durationMs: number;
}

const filePaths = async (snapshot: RepositorySnapshot) => (await checkedGit(snapshot.sourcePath!, "ls-tree", "-r", "--name-only", snapshot.commitSha))
  .split("\n").filter(path => path && !path.startsWith(".devstudio/"));

/**
 * Model-assisted decomposition. Reasoning and planning come from a model; everything durable (plan, approval, evidence)
 * stays with the platform, and a person still approves every plan. Agent selection and failure handling are delegated to
 * the heuristic supervisor. Any problem with the model path returns the heuristic single-package plan with a note saying
 * why: a model failure never reaches the caller as an error.
 */
export class ModelSupervisor implements PiSupervisor {
  readonly name = "model-supervisor";
  constructor(private base: PiSupervisor, private proposer: PlanProposer,
    private options: { timeoutMs?: number; listPaths?: (snapshot: RepositorySnapshot) => Promise<string[]>;
      /** prompt revisions (the Studio overlay); the seeds when absent */
      prompts?: PromptResolver;
      /** where the rendered prompt and the raw reply are stored; without it the plan records only the revisions */
      artifacts?: { put(content: string, mediaType?: string): { uri: string } };
      /** wave3-B3: what the prompt and the reply pass through before they are sent or kept (secrets out); unchanged when absent */
      redact?: (text: string) => string } = {}) {}

  selectAgent(wp: WorkPackage, availability: Record<HarnessId, HarnessCapabilities>) { return this.base.selectAgent(wp, availability); }
  classifyFailure(failure: Parameters<PiSupervisor["classifyFailure"]>[0]) { return this.base.classifyFailure(failure); }

  async plan(input: PlanInput): Promise<PlanOutput> {
    const heuristic = await this.base.plan(input); // configuration errors still throw, exactly as without decomposition
    if (!input.initiative.decompose) return heuristic;
    const record: PlanningRecord = { promptRefs: [] };
    const variant = input.planning?.variant;
    try {
      return this.provenance(await this.decompose(input, heuristic, record), record, variant);
    } catch (error) {
      if (error instanceof PlanRouteError) record.route ??= error.route; // wave3-B3
      return this.provenance(this.fallback(heuristic, this.redact(error instanceof Error ? error.message : String(error))), record, variant);
    }
  }

  /**
   * Runs the planner once with the given planning prompt and reports the outcome instead of making a plan: the rendered
   * prompt, the raw reply, the validation result and the packages and layers it would produce. The proposer, its sandbox
   * and the timeout are the same as for a real plan; nothing is written anywhere.
   */
  async trial(input: Parameters<PiSupervisor["plan"]>[0], prompt: ResolvedPrompt): Promise<PlanningTrial> {
    const started = Date.now();
    const heuristic = await this.base.plan(input);
    const record: PlanningRecord = { promptRefs: [] };
    const outcome = (fields: Partial<PlanningTrial>): PlanningTrial => ({ ok: false, prompt: record.prompt ?? null, reply: record.reply ?? null, via: record.via ?? null,
      promptRef: record.promptRefs[0] ?? null, packages: [], layers: [], decisions: [], durationMs: Date.now() - started, ...fields });
    try {
      const plan = await this.decompose({ ...input, planning: { prompt } }, heuristic, record);
      return outcome({ ok: true, packages: plan.packages, layers: layerPlan(plan.packages), decisions: plan.solutionDesign.decisions });
    } catch (error) {
      const reason = this.redact(error instanceof Error ? error.message : String(error)).replace(/^the proposed plan was rejected: /, "");
      return outcome({ reason, failure: record.rejected || record.reply !== undefined ? "rejected" : record.prompt ? "model" : "not-split" });
    }
  }

  /** The plan records which prompt revisions it used, and the prompt and reply themselves as artifacts (docs/prompt-plan.md §3.4). */
  private provenance(plan: PlanOutput, record: PlanningRecord, variant?: string): PlanOutput {
    if (!record.prompt) return plan;
    const store = this.options.artifacts;
    return { ...plan, promptRefs: record.promptRefs, ...(variant && { promptVariant: variant }), ...(record.route && { plannerRoute: record.route }), // wave3-B3
      ...(store && { planningArtifacts: { prompt: store.put(record.prompt, "text/markdown").uri, ...(record.reply !== undefined && { reply: store.put(record.reply, "text/plain").uri }) } }) };
  }

  private redact(text: string) { return this.options.redact ? this.options.redact(text) : text; } // wave3-B3

  private fallback(heuristic: PlanOutput, reason: string): PlanOutput {
    const plain = reason.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "") || "unknown problem";
    const kept = heuristic.packages.length === 1 ? "Planned as a single package." : "Kept the standard plan.";
    return { ...heuristic, solutionDesign: { ...heuristic.solutionDesign, decisions: [...heuristic.solutionDesign.decisions,
      `Could not break this into steps: ${plain}. ${kept}`] } };
  }

  /**
   * What the planning prompt is rendered from for this task: the request and each repository's file listing at its
   * snapshot. Throws when the task is not split into steps (its kind of work, a selected folder, no checkout).
   */
  async planningInput(input: Parameters<PiSupervisor["plan"]>[0], heuristic?: PlanOutput) {
    const { initiative, repos } = input;
    const templates = (heuristic ?? await this.base.plan(input)).packages;
    if (templates.length !== repos.length || templates.some((t, i) => t.spec.repositories[0].id !== repos[i].repo.id)) {
      throw new Error("the standard plan does not have exactly one package per repository");
    }
    const workflows = [...new Set(templates.map(t => t.spec.workflow))];
    const workflow = workflows[0];
    if (workflows.length !== 1 || !workflow || !DECOMPOSABLE.includes(workflow) || templates.some(t => t.spec.output === "report")) {
      throw new Error(`${workflows.length === 1 ? workflow ?? "this" : "mixed"} plans are not split into steps`);
    }
    if (repos.length > 1 && workflow === "migration") throw new Error("migrations across repositories keep their declared order and are not split");
    for (const { repo, snapshot } of repos) {
      if (initiative.sources?.[repo.id]?.folder) throw new Error("a selected source folder already limits the scope");
      if (!snapshot.sourcePath) throw new Error(`${repo.name} has no source checkout to read`);
    }
    const loaded = await Promise.all(repos.map(async ({ repo, profile, snapshot }) =>
      ({ repository: repo, profile, snapshot, checkoutPath: snapshot.sourcePath!, paths: await (this.options.listPaths ?? filePaths)(snapshot) })));
    const directories = exportNames(loaded.map(r => r.repository.name));
    const planningInput: PlanningInput = { initiative, paths: loaded[0].paths, workflow, verifyCommand: templates[0].spec.verifyCommand, maxPackages: MAX_PACKAGES,
      repositories: loaded.map((r, i) => ({ name: r.repository.name, directory: directories[i], paths: r.paths, verifyCommand: templates[i].spec.verifyCommand })) };
    return { planningInput, loaded, templates };
  }

  private async decompose(input: PlanInput, heuristic: PlanOutput, record: PlanningRecord): Promise<PlanOutput> {
    const { initiative, repos, availability } = input;
    const { planningInput, loaded, templates } = await this.planningInput(input, heuristic);
    const harnesses = (Object.keys(availability) as HarnessId[]).filter(id => {
      const caps = availability[id] as (HarnessCapabilities & { auth?: { ok: boolean } }) | undefined;
      return !!caps?.available && caps.auth?.ok !== false && id !== "fixture";
    });
    const timeoutMs = this.options.timeoutMs ?? plannerTimeoutMs();
    const prompts = this.options.prompts ?? promptRegistry();
    const planning = input.planning?.prompt ?? prompts.resolve("planning.decompose"), objective = prompts.resolve("planning.package-objective");
    const prompt = this.redact(renderPlanningPrompt(planningInput, planning, prompts.partials())); // wave3-B3: secrets never reach a planner
    record.prompt = prompt;
    record.promptRefs = [refOf(planning), refOf(objective)];
    let timer: NodeJS.Timeout | undefined;
    const proposal = await Promise.race([
      this.proposer.propose({ initiative, ...loaded[0], repository: loaded[0].repository, repositories: loaded, harnesses, prompt, timeoutMs }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`the model did not answer within ${Math.round(timeoutMs / 1000)} seconds`)), timeoutMs); }),
    ]).finally(() => clearTimeout(timer));
    record.reply = this.redact(typeof proposal.raw === "string" ? proposal.raw : JSON.stringify(proposal.raw, null, 2));
    record.via = proposal.via;
    if (proposal.route) record.route = proposal.route; // wave3-B3
    const parsed = typeof proposal.raw === "string" ? parseProposalText(record.reply) : proposal.raw; // wave3-B3: the redacted reply
    const checked = validateProposal(parsed, loaded.length > 1
      ? { repositories: loaded.map(r => ({ id: r.repository.id, name: r.repository.name, paths: r.paths })) } : { paths: loaded[0].paths });
    if (!checked.ok) { record.rejected = checked.reason; throw new Error(`the proposed plan was rejected: ${checked.reason}`); }
    const names = directoryNames(repos.map(r => r.repo.name));
    const packages = checked.proposal.packages.map(item => this.build(item, templates, repos.map(r => r.repo.id), names, initiative.objective, objective, prompts.partials()));
    const layers = layerPlan(packages); // throws on cycles
    const conflicts = detectScopeConflicts(packages);
    const crossRepo = packages.filter(p => p.spec.dependencies.some(d => { const upstream = packages.find(q => q.metadata.id === d.package); return !!upstream && !upstream.spec.repositories.some(r => r.id === p.spec.repositories[0].id); }));
    const shared = packages.filter(p => p.spec.repositories.length > 1);
    const decisions = [...heuristic.solutionDesign.decisions,
      `Split into ${packages.length} work package${packages.length === 1 ? "" : "s"} in ${layers.length} layer${layers.length === 1 ? "" : "s"}${repos.length > 1 ? ` across ${repos.length} repositories` : ""} by a model (${proposal.via}); a person approves the plan before anything runs.`,
      ...checked.proposal.rationale ? [`Why it was split this way: ${checked.proposal.rationale.slice(0, 600)}`] : [],
      ...shared.map(p => `${p.metadata.id} changes ${p.spec.repositories.length} repositories together, in one shared workspace.`),
      ...crossRepo.map(p => `${p.metadata.id} waits for work in another repository to be integrated first.`),
      ...conflicts.slice(0, 3).map(c => `${c.a} and ${c.b} touch overlapping paths (${c.detail}); they will run one at a time.`)];
    return { ...heuristic, packages, planner: `model-supervisor via ${proposal.via}`,
      solutionDesign: { ...heuristic.solutionDesign, components: packages.map(p => p.spec.title), decisions } };
  }

  /** One proposed package on top of the heuristic package: it keeps the skill lock, checks, harness choice and protected defaults. */
  private build(item: ProposedPackage, templates: WorkPackage[], repositoryIds: string[], dirs: string[], overall: string,
    objectiveTemplate?: ResolvedPrompt, partials?: Record<string, string>): WorkPackage {
    const indexOf = (id?: string) => Math.max(0, repositoryIds.indexOf(id ?? repositoryIds[0]));
    const template = templates[indexOf(item.repositoryId)];
    const w = structuredClone(template);
    const spans = (item.repositoryIds?.length ?? 0) > 1;
    // one step over several repositories: each repository keeps its own baseline and check, and the combined check runs each in its directory
    if (spans) {
      const members = item.repositoryIds!.map(id => ({ template: templates[indexOf(id)], dir: dirs[indexOf(id)] }));
      if (members.some(({ template: t }) => Object.keys(t.spec.checks ?? {}).length)) throw new Error("this kind of work has its own checks per repository, so it cannot be one step across repositories");
      w.spec.repositories = members.map(({ template: t, dir }) => ({ ...structuredClone(t.spec.repositories[0]), dir, ...(t.spec.verifyCommand && { verifyCommand: t.spec.verifyCommand }) }));
      w.spec.verifyCommand = compositeCommand(members.map(({ template: t, dir }) => ({ dir, command: t.spec.verifyCommand })));
    }
    const verifiable = !!w.spec.verifyCommand;
    w.metadata.id = item.id;
    w.spec.title = item.title;
    w.spec.objective = renderPackageObjective({ objective: item.objective, request: overall }, objectiveTemplate, partials);
    const inherited = spans ? item.repositoryIds!.flatMap(id => templates[indexOf(id)].spec.scope.protected.map(glob => `${dirs[indexOf(id)]}/${glob}`)) : template.spec.scope.protected;
    w.spec.scope = { writable: item.writable, protected: [...new Set([...inherited, ...item.protected])] };
    w.spec.dependencies = item.dependsOn.map(dep => ({ package: dep, kind: "artifact" as const, condition: "integrated" }));
    // The model may add criteria, never remove the ones the heuristic plan requires; tests_pass needs a verification command.
    w.spec.acceptance = [...new Set([...template.spec.acceptance, ...item.acceptance.filter(name => verifiable || name !== "tests_pass")])];
    w.spec.complexity = { ...item.complexity };
    return w;
  }
}
