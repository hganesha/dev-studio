import type { FastifyInstance, FastifyReply } from "fastify";
import type { Platform } from "./platform.ts";
import { scrubSecrets } from "../../../packages/persistence/secrets.ts";

const KINDS: Record<string, "environment" | "runner"> = { environments: "environment", runners: "runner" };

/**
 * Environments, runner settings and secrets (items 7.4 and 7.7). Every change is admin-only when sign-in is configured
 * (access.ts lets no other role PUT or DELETE); setting or removing a secret also needs a signed-in person.
 */
export async function registerEnvironmentRoutes(app: FastifyInstance, p: Platform) {
  const fail = (reply: FastifyReply, e: any) => reply.code(e?.status ?? 400).send({ error: e?.message ?? String(e) });
  const wrap = (fn: (req: any) => any) => async (req: any, reply: FastifyReply) => { try { return await fn(req); } catch (e) { return fail(reply, e); } };

  // Last line of defence: no response body ever carries a stored secret value, whatever produced it (an error message from
  // a tool, a registry reply). The routes below never put one there; this catches anything that would.
  app.addHook("onSend", async (_req, _reply, payload) => {
    if (typeof payload !== "string" || !p.secrets.list().length) return payload;
    try { return scrubSecrets(payload, p.secrets.values()); } catch { return payload; }
  });

  app.get("/api/settings/environments", wrap(async () => p.environments.view()));
  app.put("/api/settings/environments/:id", wrap(async (req) => p.environments.saveEnvironment({ ...req.body, id: req.params.id }, req.studioIdentity?.id)));
  app.delete("/api/settings/environments/:id", wrap(async (req) => p.environments.deleteEnvironment(req.params.id, req.studioIdentity?.id)));
  app.put("/api/settings/runners/:id/model-tiers", wrap(async (req) => p.environments.setRunnerTiers(req.params.id, req.body?.table ?? null, req.studioIdentity?.id)));
  app.delete("/api/runners/:id", wrap(async (req) => p.environments.deleteRunner(req.params.id, req.studioIdentity?.id)));
  // write-only: the response says whether the secret is set, never what it is
  app.put("/api/settings/:kind/:id/secrets/:name", wrap(async (req) =>
    p.environments.setSecret(KINDS[req.params.kind], req.params.id, req.params.name, req.body?.value, req.studioIdentity)));
  app.delete("/api/settings/:kind/:id/secrets/:name", wrap(async (req) =>
    p.environments.removeSecret(KINDS[req.params.kind], req.params.id, req.params.name, req.studioIdentity)));
}
