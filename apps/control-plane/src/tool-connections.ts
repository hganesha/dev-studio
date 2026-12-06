import type { FastifyInstance, FastifyReply } from "fastify";
import { DEFAULT_STUDIO_WORKSPACE_ID, type ToolConnection, type ToolDefinition } from "../../../packages/contracts/index.ts";
import type { OperationalStore } from "../../../packages/persistence/store.ts";
import type { EventLedger } from "../../../packages/evidence-ledger/ledger.ts";
import { newId, nowIso } from "../../../packages/common/canonical.ts";
import { TOOL_REGISTRY } from "../../../packages/studio-tools/registry.ts";
import { CONNECTION_TOOLS } from "../../../packages/studio-tools/handlers.ts";
import { ScopeError } from "./scope.ts";
import type { Platform } from "./platform.ts";

/**
 * wave3-B2: Settings → Connections → Tool connections (docs/core-mcp-plan.md "Operator controls and evidence"). An admin
 * approves a managed connection for one Studio workspace: the source it reads through (a connected GitHub App), the
 * repositories it may read and the tools it backs, each pinned to the schema the admin saw. Projects then choose from the
 * workspace's approved connections. Nothing here holds or shows a secret. Only Refresh calls out: it asks GitHub about each
 * installation the connection reads through, through the GitHub service, before it checks health.
 */
export interface ToolConnectionDeps {
  store: OperationalStore; ledger: EventLedger;
  /** Asks GitHub about one installation and updates what Studio holds (the GitHub service's verifyInstallation). */
  verifyInstallation?: (connectionId: string, installationId: number, opts: { by?: string }) => Promise<unknown>;
}
export function createToolConnectionService(d: ToolConnectionDeps) {
  const S = () => d.store.state;
  const record = (eventType: string, by: string, payload: Record<string, unknown>) =>
    d.ledger.emitEvent({ eventType, initiativeId: "-", actor: { type: "human", identity: by }, payload: { scope: "workspace", ...payload } });
  const connection = (id: string) => {
    const found = S().toolConnections[id];
    if (!found) throw new ScopeError(`unknown tool connection ${id}`, 404);
    return found;
  };
  const workspaceOf = (raw: unknown) => {
    const id = raw === undefined || raw === null || raw === "" ? DEFAULT_STUDIO_WORKSPACE_ID : String(raw);
    if (!S().studioWorkspaces[id]) throw new ScopeError(`unknown Studio workspace ${id}`, 404);
    return id;
  };
  const guard = (current: { revision: number }, revision: unknown) => {
    if (revision !== current.revision) throw new ScopeError("This connection changed since you loaded it. Reload and compare before saving.", 409, { code: "stale-revision", current });
  };

  /** Whether the source still grants what the connection reads: the App, and each repository's binding and installation. */
  function health(c: Pick<ToolConnection, "sourceId" | "resourceIds">): { ok: boolean; consent: boolean; detail: string } {
    const app = S().githubApps[c.sourceId];
    if (!app || app.state !== "active") return { ok: false, consent: false, detail: "The GitHub App this connection reads through was disconnected." };
    const problems: string[] = [];
    let consent = true;
    for (const id of c.resourceIds) {
      const b = S().repositoryBindings[id];
      if (!b) { problems.push("a repository is no longer bound"); continue; }
      const inst = S().githubInstallations[`${b.connectionId}:${b.installationId}`];
      if (!inst || inst.state !== "active") { consent = false; problems.push(`the installation for ${b.owner}/${b.name} is ${inst?.state ?? "missing"}`); continue; }
      if (b.state !== "bound") problems.push(`${b.owner}/${b.name} is ${b.state}`);
      else if (!["read", "write", "admin"].includes(inst.permissions.checks ?? "") && !["read", "write", "admin"].includes(inst.permissions.statuses ?? "")) {
        problems.push(`${b.owner}/${b.name}: grant Checks read so CI is visible`);
      }
    }
    return problems.length ? { ok: false, consent, detail: `Not ready: ${problems.slice(0, 3).join("; ")}.` }
      : { ok: true, consent: true, detail: `Readable: ${c.resourceIds.length} ${c.resourceIds.length === 1 ? "repository" : "repositories"}, as the App last reported them.` };
  }

  /** What Settings shows: the record, its credential state (never a credential), its resources and the projects using it. */
  function view(c: ToolConnection) {
    const app = S().githubApps[c.sourceId];
    const h = c.state === "revoked" ? undefined : health(c);
    const credential = c.state === "revoked" ? { state: "revoked", detail: "Revoked. Studio no longer reads through it." }
      : !app || app.state !== "active" ? { state: "missing", detail: "The GitHub App was disconnected." }
      : !h!.consent ? { state: "suspended", detail: "An installation was suspended or removed on GitHub." }
      : { state: "ready", detail: `Short-lived tokens from the ${app.slug} App, minted by Studio. The agent never receives one.` };
    return { ...c, credential,
      resources: c.resourceIds.map(id => { const b = S().repositoryBindings[id]; return { id, repository: b ? `${b.owner}/${b.name}` : "(no longer bound)", state: b?.state ?? "revoked" }; }),
      projects: Object.values(S().projects).filter(p => p.toolConnectionIds?.includes(c.id)).map(p => ({ id: p.id, name: p.name })) };
  }
  const list = (studioWorkspaceId?: string) => Object.values(S().toolConnections)
    .filter(c => !studioWorkspaceId || c.studioWorkspaceId === studioWorkspaceId).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(view);
  /** What an admin can approve in a workspace: connected Apps with repositories bound there, and the tools a connection can back. */
  function sources(studioWorkspaceId?: string) {
    return Object.values(S().githubApps).filter(a => a.state === "active").map(a => ({ sourceId: a.id, provider: "github-app" as const, origin: `https://${a.host}`,
      label: `${a.slug} on ${a.host}`, resources: Object.values(S().repositoryBindings).filter(b => b.connectionId === a.id && b.state === "bound" &&
        (!studioWorkspaceId || b.studioWorkspaceId === studioWorkspaceId)).map(b => ({ id: b.id, repository: `${b.owner}/${b.name}`, studioWorkspaceId: b.studioWorkspaceId })) }));
  }
  const tools = () => CONNECTION_TOOLS.map(id => ({ id, description: TOOL_REGISTRY[id as keyof typeof TOOL_REGISTRY].description }));

  function create(input: Record<string, unknown>, by: string) {
    const studioWorkspaceId = workspaceOf(input.studioWorkspaceId);
    const name = typeof input.name === "string" ? input.name.trim().replace(/\s+/g, " ") : "";
    if (!name || name.length > 80) throw new ScopeError("A tool connection needs a name of 1 to 80 characters", 400);
    if (input.provider !== "github-app") throw new ScopeError("provider is github-app", 400);
    const app = S().githubApps[String(input.sourceId)];
    if (!app || app.state !== "active") throw new ScopeError("Choose a connected GitHub App", 400);
    const resourceIds = Array.isArray(input.resourceIds) ? [...new Set(input.resourceIds.map(String))] : [];
    if (!resourceIds.length || resourceIds.length > 50) throw new ScopeError("Choose 1 to 50 repositories the connection may read", 400);
    for (const id of resourceIds) {
      const b = S().repositoryBindings[id];
      if (!b || b.connectionId !== app.id || b.state !== "bound") throw new ScopeError(`${id} is not a repository bound through this App`, 400);
      if (b.studioWorkspaceId !== studioWorkspaceId) throw new ScopeError(`${b.owner}/${b.name} is bound into another Studio workspace`, 400);
    }
    const toolIds = Array.isArray(input.tools) ? [...new Set(input.tools.map(String))] : [];
    if (!toolIds.length || toolIds.some(t => !CONNECTION_TOOLS.includes(t as ToolDefinition["id"]))) throw new ScopeError(`tools are chosen from ${CONNECTION_TOOLS.join(", ")}`, 400);
    if (Object.values(S().toolConnections).some(c => c.studioWorkspaceId === studioWorkspaceId && c.state !== "revoked" && c.name.toLowerCase() === name.toLowerCase())) {
      throw new ScopeError(`a tool connection named ${name} already exists`, 409);
    }
    const at = nowIso();
    const created: ToolConnection = { id: newId("TC").toLowerCase(), studioWorkspaceId, name, provider: "github-app", sourceId: app.id, origin: `https://${app.host}`,
      resourceIds, tools: toolIds.map(id => ({ id: id as ToolDefinition["id"], schemaDigest: TOOL_REGISTRY[id as keyof typeof TOOL_REGISTRY].schemaDigest })),
      state: "active", revision: 1, createdAt: at, createdBy: by };
    const h = health(created);
    created.probe = { at, ok: h.ok, detail: h.detail };
    if (!h.consent) created.state = "suspended";
    d.store.mutate(s => { s.toolConnections[created.id] = created; });
    record("tool.connection.created", by, { id: studioWorkspaceId, connectionId: created.id, provider: created.provider, origin: created.origin,
      resources: resourceIds.length, tools: toolIds });
    return view(created);
  }

  /**
   * Asks GitHub about each installation the connection reads through, then checks the source again. When GitHub cannot be
   * reached, the probe fails and says so, and the state follows what Studio last knew. A revoked connection stays revoked.
   */
  async function refresh(id: string, by: string) {
    const current = connection(id);
    if (current.state === "revoked") throw new ScopeError("This connection was revoked, so there is nothing to refresh.", 409);
    const installations = new Map<string, { connectionId: string; installationId: number; repository: string }>();
    for (const rid of current.resourceIds) {
      const b = S().repositoryBindings[rid];
      if (b && b.connectionId === current.sourceId) installations.set(`${b.connectionId}:${b.installationId}`, { connectionId: b.connectionId, installationId: b.installationId, repository: `${b.owner}/${b.name}` });
    }
    const unreachable: string[] = [];
    const app = S().githubApps[current.sourceId];
    if (d.verifyInstallation && app?.state === "active") {
      for (const inst of installations.values()) {
        try { await d.verifyInstallation(inst.connectionId, inst.installationId, { by }); }
        catch (e: any) { unreachable.push(`${inst.repository}: ${String(e?.message ?? e).slice(0, 160)}`); }
      }
    }
    const h = health(current);
    const asked = d.verifyInstallation ? installations.size - unreachable.length : 0;
    const detail = unreachable.length ? `Could not ask GitHub (${unreachable.slice(0, 2).join("; ")}). ${h.detail}`
      : asked ? h.detail.replace("as the App last reported them", "as GitHub reported them just now") : h.detail;
    d.store.mutate(() => {
      current.probe = { at: nowIso(), ok: h.ok && !unreachable.length, detail };
      current.state = h.consent ? "active" : "suspended";
      current.revision += 1; current.updatedAt = nowIso(); current.updatedBy = by;
    });
    record("tool.connection.refreshed", by, { id: current.studioWorkspaceId, connectionId: id, ok: current.probe!.ok, state: current.state,
      askedGitHub: asked, ...(unreachable.length && { unreachable: unreachable.length }) });
    return view(current);
  }

  function revoke(id: string, input: Record<string, unknown>, by: string) {
    const current = connection(id);
    guard(current, input.revision);
    if (current.state === "revoked") return view(current);
    d.store.mutate(() => { current.state = "revoked"; current.revokedAt = nowIso(); current.revokedBy = by; current.revision += 1; });
    record("tool.connection.revoked", by, { id: current.studioWorkspaceId, connectionId: id });
    return view(current);
  }

  /** A project chooses from its workspace's approved connections (an empty list chooses none). */
  function chooseForProject(projectId: string, input: Record<string, unknown>, by: string) {
    const project = S().projects[projectId];
    if (!project) throw new ScopeError(`unknown project ${projectId}`, 404);
    if (!Array.isArray(input.connectionIds)) throw new ScopeError("connectionIds is a list of tool connection IDs", 400);
    const ids = [...new Set(input.connectionIds.map(String))];
    for (const id of ids) {
      const c = connection(id);
      if (c.studioWorkspaceId !== project.studioWorkspaceId) throw new ScopeError(`${c.name} belongs to another Studio workspace`, 400);
      if (c.state === "revoked") throw new ScopeError(`${c.name} was revoked; choose an approved connection`, 400);
    }
    d.store.mutate(() => { if (ids.length) project.toolConnectionIds = ids; else delete project.toolConnectionIds; });
    record("project.tool_connections.updated", by, { id: project.studioWorkspaceId, projectId, connectionIds: ids });
    return { projectId, toolConnectionIds: ids };
  }

  return { list, view, sources, tools, create, refresh, revoke, chooseForProject, health };
}
export type ToolConnectionService = ReturnType<typeof createToolConnectionService>;

/** Changing a tool connection or a project's choice needs an admin when sign-in is configured (access.ts allows no other role). */
export async function registerToolConnectionRoutes(app: FastifyInstance, p: Platform) {
  const by = (req: any) => req.studioIdentity?.id ?? "studio-user";
  const wrap = (fn: (req: any, reply: FastifyReply) => any) => async (req: any, reply: FastifyReply) => {
    try { return await fn(req, reply); }
    catch (e: any) {
      if (e instanceof ScopeError) return reply.code(e.status).send({ error: e.message, ...e.body });
      return reply.code(400).send({ error: e?.message ?? String(e) });
    }
  };
  const workspace = (req: any) => typeof req.query?.studioWorkspaceId === "string" && req.query.studioWorkspaceId ? req.query.studioWorkspaceId : undefined;
  app.get("/api/tool-connections", wrap(async (req) => ({ connections: p.toolConnections.list(workspace(req)), sources: p.toolConnections.sources(workspace(req)),
    tools: p.toolConnections.tools() })));
  app.post("/api/tool-connections", wrap(async (req, reply) => reply.code(201).send(p.toolConnections.create(req.body ?? {}, by(req)))));
  app.post("/api/tool-connections/:id/refresh", wrap(async (req) => p.toolConnections.refresh(req.params.id, by(req))));
  app.post("/api/tool-connections/:id/revoke", wrap(async (req) => p.toolConnections.revoke(req.params.id, req.body ?? {}, by(req))));
  app.put("/api/projects/:id/tool-connections", wrap(async (req) => p.toolConnections.chooseForProject(req.params.id, req.body ?? {}, by(req))));
}
