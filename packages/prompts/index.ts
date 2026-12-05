import type { AgentContextBundle, ResourceBinding } from "../contracts/index.ts";
import { promptRegistry, type PromptId } from "./registry.ts";
import { renderTemplate } from "./render.ts";
import { codexReportView, launchWrapperView, packageObjectiveView, planningView, servicesNoteView, taskBriefView, type PlanningInput } from "./views.ts";

export { PromptRegistry, promptRegistry, PROMPT_IDS, PROMPT_VIEWS, type PromptId, type PromptSeed, type PromptPartial } from "./registry.ts";
export { renderTemplate, expandPartials, partialNames } from "./render.ts";
export type { PlanningInput, PromptRepository, PlanningView, TaskBriefView } from "./views.ts";

/** Renders a seed template against a view its view builder made. */
export function renderPrompt(id: PromptId, view: object): string {
  const registry = promptRegistry();
  return renderTemplate(registry.prompt(id).body, view, registry.partials());
}
const params = (id: PromptId) => promptRegistry().prompt(id).params;

/** planning.decompose: the prompt the planner harness receives. */
export const renderPlanningPrompt = (input: PlanningInput) =>
  renderPrompt("planning.decompose", planningView(input, params("planning.decompose")));

/** planning.package-objective: the objective of one proposed package, which reminds the agent of the whole request. */
export const renderPackageObjective = (input: { objective: string; request: string }) =>
  renderPrompt("planning.package-objective", packageObjectiveView(input));

/** dispatch.task-brief: the brief rendered from the context bundle. */
export const renderBrief = (ctx: AgentContextBundle, reportDelivery: "file" | "reply" = "file") =>
  renderPrompt("dispatch.task-brief", taskBriefView(ctx, { reportDelivery }));

/** dispatch.launch-wrapper: the prompt a CLI harness is started with. */
export const renderLaunchPrompt = (brief: string) => renderPrompt("dispatch.launch-wrapper", launchWrapperView(brief));

/** dispatch.codex-report-suffix: the Codex exec prompt for report workflows. */
export const renderCodexReportPrompt = (prompt: string) => renderPrompt("dispatch.codex-report-suffix", codexReportView(prompt));

/** dispatch.services-note: the isolated-services section appended to TASK.md; empty without services. */
export const renderServicesNote = (bindings: ResourceBinding[] = []) => renderPrompt("dispatch.services-note", servicesNoteView(bindings));

/** criteria.help: one-line meaning of a canonical acceptance criterion. */
export const criterionHelp = (name: string) => promptRegistry().criterionHelp(name);
