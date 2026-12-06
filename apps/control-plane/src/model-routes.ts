import type { FastifyInstance, FastifyReply } from "fastify";
import type { Platform } from "./platform.ts";
import { ScopeError } from "./scope.ts";
import { PROVIDERS } from "./model-connections.ts";

/**
 * Model connections and execution profiles (wave2-B2). Changing either needs an admin when sign-in is configured (access.ts
 * lets no other role PUT, DELETE or POST here); choosing a task's profile is an operator action like choosing its other
 * options. No response carries a provider key: a connection shows only whether its key is set.
 */
export async function registerModelRoutes(app: FastifyInstance, p: Platform) {
  const by = (req: any) => req.studioIdentity?.id ?? "studio-user";
  const wrap = (fn: (req: any, reply: FastifyReply) => any) => async (req: any, reply: FastifyReply) => {
    try { return await fn(req, reply); }
    catch (e: any) {
      if (e instanceof ScopeError) return reply.code(e.status).send({ error: e.message, ...e.body });
      return reply.code(400).send({ error: e?.message ?? String(e) });
    }
  };
  const workspace = (req: any) => typeof req.query?.studioWorkspaceId === "string" && req.query.studioWorkspaceId ? req.query.studioWorkspaceId : undefined;

  app.get("/api/model-connections", wrap(async (req) => ({ connections: p.models.list(workspace(req)),
    providers: Object.fromEntries(Object.entries(PROVIDERS).map(([id, v]) => [id, { label: v.label, baseUrl: v.baseUrl, harnesses: v.harnesses }])) })));
  app.post("/api/model-connections", wrap(async (req, reply) => reply.code(201).send(p.models.create(req.body ?? {}, by(req)))));
  app.put("/api/model-connections/:id/key", wrap(async (req) => p.models.replaceKey(req.params.id, req.body ?? {}, by(req))));
  app.post("/api/model-connections/:id/probe", wrap(async (req) => p.models.probe(req.params.id, by(req))));
  app.post("/api/model-connections/:id/revoke", wrap(async (req) => p.models.revoke(req.params.id, req.body ?? {}, by(req))));

  app.get("/api/execution-profiles", wrap(async (req) => p.models.profiles(workspace(req))));
  app.post("/api/execution-profiles", wrap(async (req, reply) => reply.code(201).send(p.models.createProfile(req.body ?? {}, by(req)))));
  app.put("/api/execution-profiles/:id", wrap(async (req) => p.models.updateProfile(req.params.id, req.body ?? {}, by(req))));
  app.delete("/api/execution-profiles/:id", wrap(async (req) => p.models.deleteProfile(req.params.id, req.query?.revision, by(req))));

  /** A task's explicit profile (`{ profileId }`, or `null` to inherit again), before its plan is approved. */
  app.post("/api/initiatives/:id/planner-route", wrap(async (req) => p.scope.chooseTaskPlannerRoute(req.params.id, req.body?.route ?? null, by(req)))); // wave3-B3 (review fix)
  app.post("/api/initiatives/:id/execution-profile", wrap(async (req) => p.scope.chooseTaskProfile(req.params.id, req.body?.profileId ?? null, by(req))));

  // wave3-B3: where a task's or a project's plans would come from, and what would be sent (never a key); and Settings'
  // "Test planning", one small request from Studio's sample request (no project data). Testing needs an admin, as a probe does.
  app.get("/api/initiatives/:id/planner-route", wrap(async (req) => p.plannerRoutes.describe({ initiativeId: req.params.id })));
  app.get("/api/projects/:id/planner-route", wrap(async (req) => p.plannerRoutes.describe({ projectId: req.params.id })));
  app.post("/api/model-connections/:id/test-planning", wrap(async (req) => p.plannerRoutes.test(req.params.id, req.body?.model, by(req))));
}
