import type { AgentContextBundle, HarnessId, PromptRef, RenderedBrief, ResourceBinding } from "../contracts/index.ts";
import { promptRegistry, refOf, type PromptId, type PromptResolver, type ResolvedPrompt } from "./registry.ts";
import { renderTemplate } from "./render.ts";
import { codexReportView, launchWrapperView, retryNoteView, servicesNoteView, taskBriefView, type RetryNoteInput } from "./views.ts";

/** Every template a dispatch uses. All are resolved, and recorded, for every attempt, so a retry can pin the full set. */
export const DISPATCH_PROMPTS: PromptId[] = ["dispatch.task-brief", "dispatch.services-note", "dispatch.retry-note", "dispatch.launch-wrapper", "dispatch.codex-report-suffix"];

/**
 * Renders the task brief once, on the control plane, during Hydrating (docs/prompt-plan.md §3.4). The result goes into the
 * context bundle; TASK.md is its `text`, and harnesses, local or on a remote runner, send `launchPrompt` (or the Codex
 * variants) instead of rendering the brief themselves, so the agent's prompt and TASK.md cannot drift apart and runners
 * never need the prompt registry.
 *
 * `pins` are the revisions of the attempt this one continues (an automatic retry or a resume from its checkpoint); without
 * them every template resolves to its active revision.
 */
export function renderDispatchBrief(ctx: AgentContextBundle, opts: {
  harness: HarnessId; prompts?: PromptResolver; pins?: Pick<PromptRef, "id" | "revision">[]; bindings?: ResourceBinding[]; retry?: RetryNoteInput | null;
  /** Text appended after the services note: the skills note for bundled skills (packages/skills). Empty or absent leaves the brief unchanged. */
  extraNote?: string;
}): RenderedBrief {
  const resolver = opts.prompts ?? promptRegistry();
  const partials = resolver.partials();
  const resolved = Object.fromEntries(DISPATCH_PROMPTS.map(id => [id, resolver.resolve(id, opts.pins?.find(pin => pin.id === id)?.revision)])) as Record<PromptId, ResolvedPrompt>;
  const render = (id: PromptId, view: object) => renderTemplate(resolved[id].body, view, partials);
  const retryNote = opts.retry ? render("dispatch.retry-note", retryNoteView(opts.retry)).trimEnd() || null : null;
  const services = render("dispatch.services-note", servicesNoteView(opts.bindings ?? []));
  const brief = (reportDelivery: "file" | "reply") => render("dispatch.task-brief", taskBriefView(ctx, { reportDelivery, retryNote })) + services + (opts.extraNote ?? "");
  const text = brief("file");
  const launchPrompt = render("dispatch.launch-wrapper", launchWrapperView(text));
  const codexReport = opts.harness === "codex" && ctx.workPackage.spec.output === "report";
  return {
    text, launchPrompt,
    ...(codexReport && { replyText: brief("reply"), codexReportPrompt: render("dispatch.codex-report-suffix", codexReportView(launchPrompt)) }),
    promptRef: refOf(resolved["dispatch.task-brief"]),
    promptRefs: DISPATCH_PROMPTS.map(id => refOf(resolved[id])),
  };
}
