import type { FastifyInstance, FastifyReply } from "fastify";
import type { Platform } from "./platform.ts";
import type { AgentContextBundle, ExecutionPlan } from "../../../packages/contracts/index.ts";
import { layerPlan } from "../../../packages/dependency-scheduler/scheduler.ts";
import { plannerTimeoutMs } from "../../../packages/planning-engine/model-supervisor.ts";
import {
  assertPromptId, planningView, PROMPT_VIEWS, PromptPermissionError, PromptValidationError, refOf, renderTemplate, samplesFor, taskBriefView,
  templateProblems, validateTemplate, type PromptActor,
} from "../../../packages/prompts/index.ts";

/**
 * Prompt API (docs/prompt-plan.md §3.5). Reading and rendering need an authenticated Studio identity whenever access control
 * is on (rendering against a real execution returns repository content); every change needs a person. Agents and runners
 * may read prompts but never change them, the same rule as for certifying registry components.
 */
export function registerPromptRoutes(app: FastifyInstance, p: Platform) {
  const wrap = (fn: (req: any, reply: FastifyReply) => any) => async (req: any, reply: FastifyReply) => {
    try { return await fn(req, reply); }
    catch (e: any) {
      if (e instanceof PromptPermissionError) return reply.code(403).send({ error: e.message });
      if (e instanceof PromptValidationError) return reply.code(400).send({ error: e.message, problems: e.problems });
      return reply.code(/^unknown prompt /.test(e?.message ?? "") ? 404 : 400).send({ error: e?.message ?? String(e) });
    }
  };
  /** Who is changing a prompt. With access control on, the authenticated identity; runners are never people. */
  const actor = (req: any): PromptActor => {
    const identity = req.studioIdentity;
    if (identity) return identity.role === "runner" ? { type: "system", identity: identity.id } : { type: "human", identity: identity.id };
    const claimed = req.body?.actor; // loopback edition without accounts: anyone may say they are an agent, and is then refused
    if (claimed && claimed.type !== "human") return { type: claimed.type === "agent" ? "agent" : "system", identity: String(claimed.identity ?? "unknown") };
    return { type: "human", identity: typeof claimed?.identity === "string" && claimed.identity.trim() ? claimed.identity : "studio-user" };
  };
  const record = (eventType: string, by: PromptActor, payload: Record<string, unknown>) =>
    p.ledger.emitEvent({ eventType, initiativeId: "-", actor: { type: "human", identity: by.identity }, payload });
  const id = (req: any) => assertPromptId(req.params.id);
  const optionalRevision = (value: unknown) => value === undefined || value === null || value === "" ? undefined : Number(value);

  app.get("/api/prompts", wrap(async () => p.prompts.list()));
  app.get("/api/prompts/:id", wrap(async (req) => {
    const promptId = id(req);
    // the planning prompt can be tried on a task; the Studio warns how long a trial may take
    return { ...p.prompts.detail(promptId), ...(promptId === "planning.decompose" && { trial: { timeoutMs: plannerTimeoutMs() } }) };
  }));

  /**
   * Renders a template against a sample context or a stored execution, without saving anything and without a model call.
   * Body: { body?, params? } for a draft, or { revision? | variant? } for a saved revision (the active one by default);
   * and { sample? } or { executionId? } (task brief only) for the context.
   */
  app.post("/api/prompts/:id/render", wrap(async (req) => {
    const promptId = id(req);
    const b = req.body ?? {};
    const draft = typeof b.body === "string";
    const picked = draft ? undefined : p.prompts.pick(promptId, typeof b.variant === "string" ? b.variant : optionalRevision(b.revision));
    const body: string = draft ? b.body : picked!.body;
    const params = draft ? b.params ?? p.prompts.resolve(promptId).params : picked!.params;
    const partials = p.prompts.partials();
    const problems = draft ? validateTemplate(p.prompts.registry, promptId, body, params) : [];
    const parseProblems = templateProblems(body, PROMPT_VIEWS[promptId], partials);
    if (parseProblems.some(problem => problem.startsWith("does not parse"))) return { text: null, problems: parseProblems };
    let view: object, context: string;
    if (b.initiativeId !== undefined) {
      if (promptId !== "planning.decompose") throw new Error("only the planning prompt renders against a task; use a sample for this prompt");
      view = planningView(await p.planningInputFor(String(b.initiativeId)), params);
      context = `task ${b.initiativeId}`;
    } else if (b.executionId !== undefined) {
      if (promptId !== "dispatch.task-brief") throw new Error("only the task brief renders against an execution; use a sample for this prompt");
      const bundle = storedContext(p, String(b.executionId));
      view = taskBriefView(bundle, { reportDelivery: "file" });
      context = `execution ${b.executionId}`;
    } else {
      const samples = samplesFor(promptId);
      const sample = b.sample === undefined ? samples[0] : samples.find(s => s.name === b.sample);
      if (!sample) throw new Error(`no sample named ${b.sample}; samples: ${samples.map(s => s.name).join(", ")}`);
      view = sample.view(params);
      context = `sample ${sample.name}`;
    }
    const text = renderTemplate(body, view, partials);
    return { text, bytes: Buffer.byteLength(text), context, view, ...(picked && { promptRef: refOf(picked) }), problems };
  }));

  app.post("/api/prompts/:id/revisions", wrap(async (req, reply) => {
    const promptId = id(req);
    const by = actor(req);
    const { body, params, note, basedOn } = req.body ?? {};
    const saved = p.prompts.save(promptId, { body, params, note, basedOn }, by);
    record("prompt.revision.saved", by, { promptId, revision: saved.revision, digest: saved.digest, basedOn: saved.basedOn, note: saved.note });
    return reply.code(201).send(saved);
  }));

  app.post("/api/prompts/:id/activate", wrap(async (req) => {
    const promptId = id(req);
    const by = actor(req);
    const detail = p.prompts.activate(promptId, req.body?.revision, by);
    record("prompt.activated", by, { promptId, revision: detail.active, digest: detail.activeRef.digest });
    return detail;
  }));

  app.put("/api/prompts/:id/variants/:name", wrap(async (req) => {
    const promptId = id(req);
    const by = actor(req);
    const variants = p.prompts.setVariant(promptId, req.params.name, req.body?.revision ?? null, by);
    record("prompt.variant.named", by, { promptId, variant: req.params.name, revision: variants[req.params.name] ?? null });
    return { variants };
  }));

  /**
   * A planning trial (docs/prompt-plan.md §4.3): runs the planner once on a task with a draft ({ body, params }), a saved
   * revision ({ revision }) or a variant ({ variant }), the active revision by default. It returns the rendered prompt, the
   * raw reply, the validation result and the packages and layers; it makes no plan. It uses model tokens and can take up to
   * the planner timeout, so the Studio asks before it runs.
   */
  app.post("/api/prompts/:id/trial", wrap(async (req) => {
    const promptId = id(req);
    if (promptId !== "planning.decompose") throw new Error("only the planning prompt can be tried on a task");
    const b = req.body ?? {};
    if (typeof b.initiativeId !== "string" || !p.store.state.initiatives[b.initiativeId]) throw new Error("choose a task to try the prompt on");
    const prompt = typeof b.body === "string" ? p.prompts.draft(promptId, b.body, b.params)
      : p.prompts.pick(promptId, typeof b.variant === "string" && b.variant ? b.variant : optionalRevision(b.revision));
    const harness = typeof b.harness === "string" && b.harness ? b.harness : undefined;
    const trial = await p.trialPlanning(b.initiativeId, prompt, harness);
    p.ledger.emitEvent({ eventType: "prompt.trial.ran", initiativeId: b.initiativeId, actor: { type: "human", identity: req.studioIdentity?.id ?? "studio-user" },
      payload: { promptId, revision: prompt.revision, digest: prompt.digest, ...(typeof b.variant === "string" && b.variant && { variant: b.variant }),
        ok: trial.ok, failure: trial.failure, via: trial.via, packages: trial.packages.length, durationMs: trial.durationMs } });
    return { ...trial, revision: prompt.revision };
  }));

  /**
   * "Export as seed": writes a saved revision to registries/prompts/<id>.md with its seed version raised, for a pull
   * request. DEVSTUDIO_PROMPT_EXPORT_DIR writes somewhere else (tests, or a checkout other than the running one).
   */
  app.post("/api/prompts/:id/export", wrap(async (req) => {
    const promptId = id(req);
    const by = actor(req);
    const written = p.prompts.exportAsSeed(promptId, req.body?.revision, by, process.env.DEVSTUDIO_PROMPT_EXPORT_DIR || undefined);
    record("prompt.seed.exported", by, { promptId, revision: req.body?.revision, version: written.version, file: written.file });
    return written;
  }));

  /** Every plan revision of a task with the prompt it was made from, to compare plans made with different variants. */
  app.get("/api/initiatives/:id/plan-revisions", wrap(async (req, reply) => {
    if (!p.store.state.initiatives[req.params.id]) return reply.code(404).send({ error: "unknown initiative" });
    return Object.values(p.store.state.plans).filter(plan => plan.initiativeId === req.params.id).sort((a, b) => a.revision - b.revision).map(plan => ({
      id: plan.id, revision: plan.revision, createdAt: plan.createdAt, planner: plan.planner, approved: plan.approved,
      promptRefs: plan.promptRefs ?? [], promptVariant: plan.promptVariant ?? null,
      packages: plan.packages.map(w => ({ id: w.metadata.id, title: w.spec.title, writable: w.spec.scope.writable, dependsOn: w.spec.dependencies.map(d => d.package) })),
      layers: layerPlan(plan.packages).length,
    }));
  }));

  /** Plans and executions that used each revision, so revisions can be compared on real work. */
  app.get("/api/prompts/:id/usage", wrap(async (req) => {
    const promptId = id(req);
    const usage: Record<number, { plans: string[]; executions: string[] }> = {};
    const add = (refs: { id: string; revision: number }[] | undefined, kind: "plans" | "executions", ref: string) => {
      const used = refs?.find(r => r.id === promptId);
      if (used) (usage[used.revision] ??= { plans: [], executions: [] })[kind].push(ref);
    };
    for (const plan of Object.values(p.store.state.plans)) add(plan.promptRefs, "plans", plan.id);
    for (const execution of Object.values(p.store.state.executions)) add(execution.promptRefs, "executions", execution.executionId);
    return { id: promptId, usage };
  }));

  /** The planning prompt a plan was made from, the model's raw reply and the revisions used (the Plan tab's disclosure). */
  app.get("/api/plans/:id/planner-prompt", wrap(async (req, reply) => {
    const plan: ExecutionPlan | undefined = p.store.state.plans[req.params.id];
    if (!plan) return reply.code(404).send({ error: "unknown plan" });
    const text = (uri?: string) => uri ? p.artifacts.get(uri)?.toString("utf8") ?? null : null;
    return { planId: plan.id, planner: plan.planner, promptRefs: plan.promptRefs ?? [],
      prompt: text(plan.planningArtifacts?.prompt), reply: text(plan.planningArtifacts?.reply) };
  }));
}

/** The context bundle an execution was hydrated with. */
function storedContext(p: Platform, executionId: string): AgentContextBundle {
  if (!p.store.state.executions[executionId]) throw new Error("unknown execution");
  const hydrated = p.ledger.query({ executionId, type: "environment.hydrated" }).at(-1);
  const ref = (hydrated?.payload as { contextRef?: string } | undefined)?.contextRef;
  const bundle = ref ? p.artifacts.getJson<AgentContextBundle>(ref) : null;
  if (!bundle) throw new Error("this execution has no stored context bundle");
  return bundle;
}
