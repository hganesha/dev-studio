import type { AgentContextBundle, ResourceBinding } from "../contracts/index.ts";
import { promptRegistry, type PromptId, type PromptResolver, type ResolvedPrompt } from "./registry.ts";
import { renderTemplate } from "./render.ts";
import { codexReportView, launchWrapperView, packageObjectiveView, planningView, servicesNoteView, taskBriefView, type PlanningInput } from "./views.ts";

export {
  PromptRegistry, promptRegistry, refOf, PROMPT_IDS, PROMPT_VIEWS,
  type PromptId, type PromptSeed, type PromptPartial, type PromptParams, type PromptResolver, type ResolvedPrompt,
} from "./registry.ts";
export { renderTemplate, expandPartials, partialNames } from "./render.ts";
export { renderDispatchBrief, DISPATCH_PROMPTS } from "./dispatch.ts";
export { PromptStore, PromptPermissionError, PromptValidationError, validateTemplate, assertPromptId, PROMPT_LIMITS, PARAM_BOUNDS, PROMPT_USE,
  type PromptRevision, type PromptState, type PromptActor, type PromptAuditEntry } from "./store.ts";
export { VIEW_VARIABLES, templateProblems, type PromptVariable } from "./variables.ts";
export { samplesFor, PLANNING_SAMPLES, BRIEF_SAMPLES, SERVICE_SAMPLE, RETRY_SAMPLES, type PromptSample } from "./samples.ts";
export { lineDiff } from "./diff.ts";
export { exportSeed, seedFileFor } from "./export.ts";
export type { PlanningInput, PromptRepository, PlanningView, TaskBriefView, RetryNoteInput } from "./views.ts";
export { taskBriefView, planningView, retryNoteView } from "./views.ts";

/** Renders a resolved template (a seed or a saved revision) against a view its view builder made. */
export const renderResolved = (prompt: ResolvedPrompt, view: object, partials: Record<string, string> = promptRegistry().partials()) =>
  renderTemplate(prompt.body, view, partials);

/** Renders a template's active revision (the seed, without an overlay) against a view. */
export function renderPrompt(id: PromptId, view: object, prompts: PromptResolver = promptRegistry()): string {
  return renderResolved(prompts.resolve(id), view, prompts.partials());
}

/** planning.decompose: the prompt the planner harness receives, from the given revision (the seed by default). */
export const renderPlanningPrompt = (input: PlanningInput, prompt: ResolvedPrompt = promptRegistry().resolve("planning.decompose"), partials?: Record<string, string>) =>
  renderResolved(prompt, planningView(input, prompt.params), partials);

/** planning.package-objective: the objective of one proposed package, which reminds the agent of the whole request. */
export const renderPackageObjective = (input: { objective: string; request: string }, prompt: ResolvedPrompt = promptRegistry().resolve("planning.package-objective"), partials?: Record<string, string>) =>
  renderResolved(prompt, packageObjectiveView(input), partials);

/** dispatch.task-brief from the seed. Dispatch renders through renderDispatchBrief, on the control plane. */
export const renderBrief = (ctx: AgentContextBundle, reportDelivery: "file" | "reply" = "file") =>
  renderPrompt("dispatch.task-brief", taskBriefView(ctx, { reportDelivery }));

/** dispatch.launch-wrapper from the seed: the prompt a CLI harness is started with. */
export const renderLaunchPrompt = (brief: string) => renderPrompt("dispatch.launch-wrapper", launchWrapperView(brief));

/** dispatch.codex-report-suffix from the seed: the Codex exec prompt for report workflows. */
export const renderCodexReportPrompt = (prompt: string) => renderPrompt("dispatch.codex-report-suffix", codexReportView(prompt));

/** dispatch.services-note from the seed: the isolated-services section appended to TASK.md; empty without services. */
export const renderServicesNote = (bindings: ResourceBinding[] = []) => renderPrompt("dispatch.services-note", servicesNoteView(bindings));

/** criteria.help: one-line meaning of a canonical acceptance criterion. */
export const criterionHelp = (name: string) => promptRegistry().criterionHelp(name);
