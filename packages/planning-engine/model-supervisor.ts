import type { ExecutionPlan, HarnessCapabilities, HarnessId, RepositorySnapshot, Workflow, WorkPackage } from "../contracts/index.ts";
import { checkedGit } from "../common/fsutil.ts";
import { detectScopeConflicts, layerPlan } from "../dependency-scheduler/scheduler.ts";
import type { PiSupervisor } from "./supervisor.ts";
import { MAX_PACKAGES, parseProposalText, validateProposal, type ProposedPackage } from "./plan-validation.ts";
import { planningPrompt, type PlanProposer } from "./plan-proposer.ts";

/** Only workflows that produce changes may be split; review, audit and demo plans are never decomposed. */
export const DECOMPOSABLE: readonly Workflow[] = ["feature", "fix", "bootstrap", "modernization", "performance", "migration", "conversion"];
const DEFAULT_TIMEOUT_MS = 300_000;

type PlanInput = Parameters<PiSupervisor["plan"]>[0];
type PlanOutput = Awaited<ReturnType<PiSupervisor["plan"]>>;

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
    private options: { timeoutMs?: number; listPaths?: (snapshot: RepositorySnapshot) => Promise<string[]> } = {}) {}

  selectAgent(wp: WorkPackage, availability: Record<HarnessId, HarnessCapabilities>) { return this.base.selectAgent(wp, availability); }
  classifyFailure(failure: Parameters<PiSupervisor["classifyFailure"]>[0]) { return this.base.classifyFailure(failure); }

  async plan(input: PlanInput): Promise<PlanOutput> {
    const heuristic = await this.base.plan(input); // configuration errors still throw, exactly as without decomposition
    if (!input.initiative.decompose) return heuristic;
    try {
      return await this.decompose(input, heuristic);
    } catch (error) {
      return this.fallback(heuristic, error instanceof Error ? error.message : String(error));
    }
  }

  private fallback(heuristic: PlanOutput, reason: string): PlanOutput {
    const plain = reason.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "") || "unknown problem";
    const kept = heuristic.packages.length === 1 ? "Planned as a single package." : "Kept the standard plan.";
    return { ...heuristic, solutionDesign: { ...heuristic.solutionDesign, decisions: [...heuristic.solutionDesign.decisions,
      `Could not break this into steps: ${plain}. ${kept}`] } };
  }

  private async decompose(input: PlanInput, heuristic: PlanOutput): Promise<PlanOutput> {
    const { initiative, repos, availability } = input;
    const template = heuristic.packages[0];
    const workflow = template?.spec.workflow;
    if (heuristic.packages.length !== 1 || !workflow || !DECOMPOSABLE.includes(workflow) || template.spec.output === "report") {
      throw new Error(`${workflow ?? "this"} plans are not split into steps`);
    }
    if (repos.length !== 1) throw new Error("splitting is supported for one repository at a time");
    const [{ repo, profile, snapshot }] = repos;
    if (initiative.sources?.[repo.id]?.folder) throw new Error("a selected source folder already limits the scope");
    if (!snapshot.sourcePath) throw new Error("the snapshot has no source checkout to read");
    const paths = await (this.options.listPaths ?? filePaths)(snapshot);
    const harnesses = (Object.keys(availability) as HarnessId[]).filter(id => {
      const caps = availability[id] as (HarnessCapabilities & { auth?: { ok: boolean } }) | undefined;
      return !!caps?.available && caps.auth?.ok !== false && id !== "fixture";
    });
    const timeoutMs = this.options.timeoutMs ?? (Number(process.env.DEVSTUDIO_PLANNER_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS);
    const prompt = planningPrompt({ initiative, paths, workflow, verifyCommand: template.spec.verifyCommand, maxPackages: MAX_PACKAGES });
    let timer: NodeJS.Timeout | undefined;
    const proposal = await Promise.race([
      this.proposer.propose({ initiative, repository: repo, profile, snapshot, checkoutPath: snapshot.sourcePath, paths, harnesses, prompt, timeoutMs }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`the model did not answer within ${Math.round(timeoutMs / 1000)} seconds`)), timeoutMs); }),
    ]).finally(() => clearTimeout(timer));
    const parsed = typeof proposal.raw === "string" ? parseProposalText(proposal.raw) : proposal.raw;
    const checked = validateProposal(parsed, { paths });
    if (!checked.ok) throw new Error(`the proposed plan was rejected: ${checked.reason}`);
    const packages = checked.proposal.packages.map(item => this.build(item, template, initiative.objective));
    const layers = layerPlan(packages); // throws on cycles
    const conflicts = detectScopeConflicts(packages);
    const decisions = [...heuristic.solutionDesign.decisions,
      `Split into ${packages.length} work package${packages.length === 1 ? "" : "s"} in ${layers.length} layer${layers.length === 1 ? "" : "s"} by a model (${proposal.via}); a person approves the plan before anything runs.`,
      ...checked.proposal.rationale ? [`Why it was split this way: ${checked.proposal.rationale.slice(0, 600)}`] : [],
      ...conflicts.slice(0, 3).map(c => `${c.a} and ${c.b} touch overlapping paths (${c.detail}); they will run one at a time.`)];
    return { ...heuristic, packages, planner: `model-supervisor via ${proposal.via}`,
      solutionDesign: { ...heuristic.solutionDesign, components: packages.map(p => p.spec.title), decisions } };
  }

  /** One proposed package on top of the heuristic package: it keeps the skill lock, checks, harness choice and protected defaults. */
  private build(item: ProposedPackage, template: WorkPackage, overall: string): WorkPackage {
    const w = structuredClone(template);
    const verifiable = !!template.spec.verifyCommand;
    w.metadata.id = item.id;
    w.spec.title = item.title;
    w.spec.objective = `${item.objective}\n\nThis is one part of a larger request; leave the other parts to the other work packages. Full request: ${overall}`;
    w.spec.scope = { writable: item.writable, protected: [...new Set([...template.spec.scope.protected, ...item.protected])] };
    w.spec.dependencies = item.dependsOn.map(dep => ({ package: dep, kind: "artifact" as const, condition: "integrated" }));
    // The model may add criteria, never remove the ones the heuristic plan requires; tests_pass needs a verification command.
    w.spec.acceptance = [...new Set([...template.spec.acceptance, ...item.acceptance.filter(name => verifiable || name !== "tests_pass")])];
    return w;
  }
}
