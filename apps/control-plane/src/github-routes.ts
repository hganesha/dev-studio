import type { FastifyInstance, FastifyReply } from "fastify";
import type { Platform } from "./platform.ts";
import { scrubSecrets } from "../../../packages/persistence/secrets.ts";

/**
 * GitHub App connections, installations, repository import and the outbound write journal (wave1-B5). When sign-in is
 * configured every change here is admin-only (access.ts lets no other role POST, PUT or DELETE these), and a change that
 * touches a secret also needs a signed-in person. No response carries a key, a webhook secret or an installation token.
 */
export async function registerGitHubRoutes(app: FastifyInstance, p: Platform) {
  const fail = (reply: FastifyReply, e: any) => reply.code(e?.status ?? 400).send({ error: scrubSecrets(e?.message ?? String(e), p.github.broker.secrets()) });
  const wrap = (fn: (req: any) => any) => async (req: any, reply: FastifyReply) => { try { return await fn(req); } catch (e) { return fail(reply, e); } };

  // last line of defence: an installation token this process held never leaves in a response body, whatever produced it
  app.addHook("onSend", async (_req, _reply, payload) => {
    const held = p.github.broker.secrets();
    return typeof payload === "string" && held.length ? scrubSecrets(payload, held) : payload;
  });

  app.get("/api/github/connections", wrap(async () => p.github.view()));
  app.post("/api/github/connections", wrap(async (req) => p.github.register(req.body ?? {}, req.studioIdentity)));
  app.put("/api/github/connections/:id/secrets/:name", wrap(async (req) => p.github.setSecret(req.params.id, req.params.name, req.body?.value, req.studioIdentity)));
  app.post("/api/github/connections/:id/installations", wrap(async (req) => p.github.addInstallation(req.params.id, req.body?.installationId, req.studioIdentity)));
  app.post("/api/github/connections/:id/refresh", wrap(async (req) => { await p.github.refresh(req.params.id, req.studioIdentity); return p.github.view(); }));
  app.post("/api/github/connections/:id/revoke", wrap(async (req) => p.github.revoke(req.params.id, req.studioIdentity)));
  app.post("/api/github/import", wrap(async (req) => p.github.importRepositories(req.body ?? {}, req.studioIdentity)));
  app.delete("/api/github/bindings/:id", wrap(async (req) => p.github.unbind(req.params.id, req.studioIdentity)));
  app.get("/api/github/bindings", wrap(async () => Object.values(p.store.state.repositoryBindings)));
  // the write journal for a delivery's branches: what Studio did on GitHub, and why it stopped when it did
  app.get("/api/github/operations", wrap(async (req) => {
    const initiative = typeof req.query?.initiativeId === "string" ? req.query.initiativeId.toLowerCase() : undefined;
    return Object.values(p.store.state.githubOperations).filter(op => !initiative || op.branch === `devstudio/delivery/${initiative}`)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }));
}
