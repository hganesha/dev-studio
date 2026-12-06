import type { FastifyInstance, FastifyReply } from "fastify";
import type { Platform } from "./platform.ts";
import { scrubSecrets } from "../../../packages/persistence/secrets.ts";
import { MergeRefusal } from "../../../packages/github-app/merge.ts"; // wave3-B1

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

  // wave2-B1: event health (webhooks received and refused, polling) beside each connection
  app.get("/api/github/connections", wrap(async () => ({ ...p.github.view(), webhooks: p.githubCi.health() })));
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

  // wave2-B1: CI and review visibility. The webhook itself is not a route here: it has its own ingress (github-webhook-ingress.ts).
  const initiative = (id: string) => { if (!p.store.state.initiatives[id]) throw Object.assign(new Error("unknown task"), { status: 404 }); return id; };
  app.get("/api/initiatives/:id/github-ci", wrap(async (req) => p.githubCi.timeline(initiative(req.params.id))));
  app.post("/api/initiatives/:id/github-ci/refresh", wrap(async (req) => {
    const results = await p.githubCi.pollInitiative(initiative(req.params.id));
    return { results, timeline: p.githubCi.timeline(req.params.id) };
  }));
  app.get("/api/github/bindings/:id/detail", wrap(async (req) => p.githubCi.bindingDetail(req.params.id)));
  // wave3-B1: governed merge. The panel reads what Studio holds; Recheck, Mark ready and Merge read GitHub at that moment.
  // A refusal (409) carries the reasons and the pull request's new facts, so the panel can show what changed.
  const merging = (fn: (req: any) => any) => async (req: any, reply: FastifyReply) => {
    try { return await fn(req); }
    catch (e: any) {
      if (e instanceof MergeRefusal) return reply.code(409).send({ error: e.message, reasons: e.reasons, ...(e.entry && { pullRequest: e.entry }) });
      return fail(reply, e);
    }
  };
  app.get("/api/initiatives/:id/merge", wrap(async (req) => p.githubMerge.panel(initiative(req.params.id), req.studioIdentity)));
  app.post("/api/initiatives/:id/merge/recheck", merging(async (req) => p.githubMerge.recheck(initiative(req.params.id), typeof req.body?.deliveryId === "string" ? req.body.deliveryId : undefined)));
  app.post("/api/initiatives/:id/merge/ready-for-review", merging(async (req) => p.githubMerge.markReady(initiative(req.params.id), req.body ?? {}, req.studioIdentity)));
  app.post("/api/initiatives/:id/merge", merging(async (req) => p.githubMerge.merge(initiative(req.params.id), req.body ?? {}, req.studioIdentity)));
  // the inbox, newest first: what arrived and what Studio did with it (normalized facts only; never a payload)
  app.get("/api/github/webhook-deliveries", wrap(async () => Object.values(p.store.state.githubWebhookInbox)
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, 200)
    .map(({ facts, ...entry }) => ({ ...entry, headSha: facts.headSha, pullRequest: facts.pullRequest?.number ?? facts.review?.pullRequest }))));
}
