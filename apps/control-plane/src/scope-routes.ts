import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Platform } from "./platform.ts";
import { DEFAULT_STUDIO_WORKSPACE_ID } from "../../../packages/contracts/index.ts";
import { installScopeChecks, unrestricted, type ScopeChecks, type ScopePair } from "./access.ts";
import { ScopeError } from "./scope.ts";

/**
 * Studio workspaces, projects and effective settings (wave 1, track B2). Changes are admin-only when sign-in is configured:
 * access.ts lets no other role POST to these paths, PUT or DELETE. Reads go through the workspace and project checks
 * installed here, which also cover every other route that names a task, plan, attempt, repository or artifact by ID.
 */
export async function registerScopeRoutes(app: FastifyInstance, p: Platform) {
  installScopeChecks(app, scopeChecks(p));
  const by = (req: any) => req.studioIdentity?.id ?? "studio-user";
  const wrap = (fn: (req: any, reply: FastifyReply) => any) => async (req: any, reply: FastifyReply) => {
    try { return await fn(req, reply); }
    catch (e: any) {
      if (e instanceof ScopeError) return reply.code(e.status).send({ error: e.message, ...e.body });
      return reply.code(400).send({ error: e?.message ?? String(e) });
    }
  };
  const view = (project: ReturnType<Platform["scope"]["project"]>) => ({ ...project,
    repositories: project.repositoryIds.flatMap(id => p.store.state.repositories[id] ? [{ id, name: p.store.state.repositories[id].name }] : []) });

  app.get("/api/studio-workspaces", wrap(async () => Object.values(p.store.state.studioWorkspaces)));
  app.post("/api/studio-workspaces", wrap(async (req, reply) => reply.code(201).send(p.scope.createWorkspace(req.body ?? {}, by(req)))));

  app.get("/api/projects", wrap(async (req) => p.scope.listProjects(typeof req.query?.studioWorkspaceId === "string" ? req.query.studioWorkspaceId : undefined).map(view)));
  app.post("/api/projects", wrap(async (req, reply) => reply.code(201).send(view(p.scope.createProject(req.body ?? {}, by(req))))));
  app.get("/api/projects/:id", wrap(async (req) => view(p.scope.project(req.params.id))));
  app.put("/api/projects/:id", wrap(async (req) => view(p.scope.updateProject(req.params.id, req.body ?? {}, by(req)))));
  app.delete("/api/projects/:id", wrap(async (req) => p.scope.deleteProject(req.params.id, req.query?.revision, by(req))));

  /** Each scoped setting for a task (`initiativeId`), a project (`projectId`, optionally with `repositoryId`) or a workspace (`studioWorkspaceId`). */
  app.get("/api/effective-settings", wrap(async (req) => {
    const { initiativeId, projectId, repositoryId, studioWorkspaceId } = req.query ?? {};
    if (typeof initiativeId === "string" && initiativeId) return p.scope.effective({ initiativeId });
    if (typeof projectId === "string" && projectId) return p.scope.effective({ projectId, ...(typeof repositoryId === "string" && repositoryId && { repositoryId }) });
    if (typeof studioWorkspaceId === "string" && studioWorkspaceId) return p.scope.effective({ studioWorkspaceId });
    throw new ScopeError("name an initiativeId, a projectId or a studioWorkspaceId", 400);
  }));
  app.get("/api/scopes/:scope/:id/settings", wrap(async (req) => p.scope.readScope(req.params.scope, req.params.id)));
  app.put("/api/scopes/:scope/:id/settings", wrap(async (req) => p.scope.writeScope(req.params.scope, req.params.id, req.body ?? {}, by(req))));
}

/** Where the resources each route names live, and how each list route is filtered (`?projectId=` narrows any of them). */
function scopeChecks(p: Platform): ScopeChecks {
  const of = p.scope.scopesOf;
  const S = () => p.store.state;
  const list = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  const prefix = (url: string, base: string) => url === base || url.startsWith(base + "/");
  /** Delivery branches carry the task ID in lower case; this finds the task it names (or returns the input, which matches none). */
  const initiativeIdOf = (id: string) => S().initiatives[id] ? id : Object.keys(S().initiatives).find(key => key.toLowerCase() === id.toLowerCase()) ?? id;
  return {
    resourceScopes(request: FastifyRequest) {
      const url = request.routeOptions.url ?? "";
      const params = (request.params ?? {}) as Record<string, string>;
      const body = (request.body ?? {}) as Record<string, any>;
      const query = (request.query ?? {}) as Record<string, any>;
      const out: ScopePair[][] = [];
      if (prefix(url, "/api/initiatives/:id")) out.push(of.initiative(params.id));
      else if (prefix(url, "/api/plans/:id")) out.push(of.plan(params.id));
      else if (prefix(url, "/api/executions/:id")) out.push(of.execution(params.id));
      else if (prefix(url, "/api/environments/:id")) out.push(of.environment(params.id));
      else if (prefix(url, "/api/repositories/:id")) out.push(of.repository(params.id));
      else if (url === "/api/artifacts/:hex") out.push(of.artifact(String(params.hex)));
      else if (url === "/api/delivery/:id/publish") out.push(of.batch(params.id));
      else if (prefix(url, "/api/projects/:id")) out.push(of.project(params.id));
      else if (url === "/api/scopes/:scope/:id/settings") {
        if (params.scope === "workspace") out.push(of.workspace(params.id));
        else if (params.scope === "project") out.push(of.project(params.id));
        else if (params.scope === "repository") out.push(of.repository(params.id));
      } else if (url === "/api/effective-settings") {
        if (query.initiativeId) out.push(of.initiative(String(query.initiativeId)));
        else if (query.projectId) out.push(of.project(String(query.projectId)));
        else if (query.studioWorkspaceId) out.push(of.workspace(String(query.studioWorkspaceId)));
        if (query.repositoryId) out.push(of.repository(String(query.repositoryId)));
      } else if (url === "/api/prompts/:id/render" || url === "/api/prompts/:id/trial") {
        if (body.initiativeId !== undefined) out.push(of.initiative(String(body.initiativeId)));
        if (body.executionId !== undefined) out.push(of.execution(String(body.executionId)));
      } else if (url === "/api/packages/:id/dispatch" || url === "/api/environments/provision") out.push(of.plan(body.planId));
      else if (url === "/api/environments/compile" || url === "/api/environments/resolve") {
        out.push(of.repository(body.repositoryId));
        if (body.planId) out.push(of.plan(body.planId));
      } else if (url === "/api/integration/enqueue") out.push(of.initiative(body.initiativeId));
      else if (url === "/api/initiatives" && request.method === "POST") {
        for (const id of list(body.repositoryIds)) out.push(of.repository(id));
        if (body.projectId) out.push(of.project(String(body.projectId)));
      } else if (url === "/api/repositories/register" && body.projectId) out.push(of.project(String(body.projectId)));
      else if (url === "/api/github/operations" && query.initiativeId) out.push(of.initiative(initiativeIdOf(String(query.initiativeId))));
      else if (url === "/api/github/import") {
        // wave1-B5: an import lands in a workspace and, from Work, in a project
        if (body.projectId) out.push(of.project(String(body.projectId)));
        if (body.studioWorkspaceId) out.push(of.workspace(String(body.studioWorkspaceId)));
      } else if (prefix(url, "/api/github/bindings/:id")) {
        // wave2-B1: a binding's detail (permissions, required checks) follows its Studio repository
        out.push(of.repository(S().repositoryBindings[params.id]?.repositoryId ?? ""));
      } else if (url === "/api/projects" && request.method === "POST") {
        out.push(of.workspace(body.studioWorkspaceId ?? DEFAULT_STUDIO_WORKSPACE_ID));
        for (const id of list(body.repositoryIds)) out.push(of.repository(id));
      }
      return out.length ? out : undefined;
    },

    filterResponse(request, payload, visible) {
      if (request.method !== "GET" || !payload || typeof payload !== "object") return payload;
      const url = request.routeOptions.url ?? "";
      const projectId = typeof (request.query as any)?.projectId === "string" && (request.query as any).projectId || undefined;
      if (unrestricted(request.studioIdentity) && !projectId) return payload;
      const inProject = (pairs: ScopePair[]) => visible(pairs) && (!projectId || pairs.some(pair => pair.projectId === projectId));
      const keep = <T>(items: unknown, where: (item: T) => ScopePair[]) => Array.isArray(items) ? (items as T[]).filter(item => inProject(where(item))) : items;
      switch (url) {
        case "/api/repositories": {
          const kept = keep<{ id: string }>(payload, r => of.repository(r.id)) as { id: string }[];
          const order = projectId ? S().projects[projectId]?.repositoryIds ?? [] : [];
          return projectId ? kept.slice().sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)) : kept;
        }
        case "/api/initiatives": return keep<{ id: string }>(payload, i => of.initiative(i.id));
        case "/api/summaries": case "/api/attention": return keep<{ initiativeId: string }>(payload, s => of.initiative(s.initiativeId));
        case "/api/executions": return keep<{ initiativeId: string }>(payload, e => of.initiative(e.initiativeId));
        case "/api/environments": return keep<{ executionId?: string }>(payload, e => of.execution(e.executionId));
        case "/api/integration/batches": case "/api/integration/groups": return keep<{ initiativeId: string }>(payload, b => of.initiative(b.initiativeId));
        case "/api/deliveries": return keep<{ id: string }>(payload, d => of.delivery(d.id));
        case "/api/events": {
          const events = (payload as { events?: unknown }).events;
          return Array.isArray(events) ? { ...payload, events: events.filter(e => visible(of.event(e))) } : payload;
        }
        case "/api/runners": {
          const leases = (payload as { leases?: unknown }).leases;
          return Array.isArray(leases) ? { ...payload, leases: leases.filter((l: { executionId: string }) => visible(of.execution(l.executionId))) } : payload;
        }
        case "/api/prompts/:id/usage": {
          const usage = (payload as { usage?: Record<string, { plans: string[]; executions: string[] }> }).usage;
          if (!usage) return payload;
          const kept = Object.fromEntries(Object.entries(usage).map(([revision, used]) => [revision, {
            plans: used.plans.filter(id => inProject(of.plan(id))), executions: used.executions.filter(id => inProject(of.execution(id))) }])
            .filter(([, used]) => (used as { plans: string[]; executions: string[] }).plans.length || (used as { executions: string[] }).executions.length));
          return { ...payload, usage: kept };
        }
        case "/api/studio-workspaces": return keep<{ id: string }>(payload, w => of.workspace(w.id));
        // wave1-B5: bindings follow their Studio repository; the write journal follows the task whose delivery branch it wrote
        case "/api/github/bindings": return keep<{ repositoryId: string }>(payload, b => of.repository(b.repositoryId));
        case "/api/github/connections": {
          // a restricted identity sees the bindings it can see, and of each installation's repositories only those bound to them
          const view = payload as { bindings?: { repositoryId: string; githubRepositoryId: number; host: string }[]; connections?: { host: string; installations?: { repositories?: { id: number }[] }[] }[] };
          const bindings = Array.isArray(view.bindings) ? keep<{ repositoryId: string; githubRepositoryId: number; host: string }>(view.bindings, b => of.repository(b.repositoryId)) as typeof view.bindings : undefined;
          if (unrestricted(request.studioIdentity)) return bindings ? { ...view, bindings } : payload;
          const reachable = new Set((bindings ?? []).map(b => `${b.host}:${b.githubRepositoryId}`));
          const connections = view.connections?.map(c => ({ ...c, installations: c.installations?.map(i => ({ ...i,
            repositories: (i.repositories ?? []).filter(r => reachable.has(`${c.host}:${r.id}`)) })) }));
          return { ...view, ...(bindings && { bindings }), ...(connections && { connections }) };
        }
        case "/api/github/operations": return keep<{ branch: string }>(payload, op => of.initiative(initiativeIdOf(op.branch.replace(/^devstudio\/delivery\//, ""))));
        // wave2-B1: an inbox entry follows the repository it names; one about an installation only, the unrestricted
        case "/api/github/webhook-deliveries": return keep<{ connectionId: string; installationId?: number; githubRepositoryId?: number }>(payload, e => {
          const binding = Object.values(S().repositoryBindings).find(b => b.connectionId === e.connectionId && b.installationId === e.installationId && b.githubRepositoryId === e.githubRepositoryId);
          return binding ? of.repository(binding.repositoryId) : [];
        });
        case "/api/projects": return Array.isArray(payload) ? (payload as { id: string }[]).filter(item => visible(of.project(item.id))) : payload;
        // wave2-B2: model connections and execution profiles belong to a Studio workspace
        case "/api/execution-profiles": return keep<{ studioWorkspaceId: string }>(payload, x => of.workspace(x.studioWorkspaceId));
        case "/api/model-connections": {
          const view = payload as { connections?: { studioWorkspaceId: string }[] };
          return Array.isArray(view.connections) ? { ...view, connections: view.connections.filter(c => visible(of.workspace(c.studioWorkspaceId))) } : payload;
        }
        // wave3-B2: tool connections, and the repositories an admin could approve, follow their Studio workspace
        case "/api/tool-connections": {
          const view = payload as { connections?: { studioWorkspaceId: string }[]; sources?: { resources: { studioWorkspaceId: string }[] }[] };
          return { ...view, ...(Array.isArray(view.connections) && { connections: view.connections.filter(c => visible(of.workspace(c.studioWorkspaceId))) }),
            ...(Array.isArray(view.sources) && { sources: view.sources.map(s => ({ ...s, resources: s.resources.filter(r => visible(of.workspace(r.studioWorkspaceId))) })) }) };
        }
        default: return payload;
      }
    },
  };
}
