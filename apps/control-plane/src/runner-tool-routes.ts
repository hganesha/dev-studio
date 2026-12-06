import type { FastifyInstance } from "fastify";
import type { Platform } from "./platform.ts";

export function registerRunnerToolRoutes(app: FastifyInstance, p: Platform) {
  p.remoteJobs.onLost = runnerId => {
    const executionIds = Object.values(p.store.state.leases)
      .filter(lease => lease.runnerId === runnerId && lease.status === "active").map(lease => lease.executionId);
    for (const id of executionIds) p.engine.runnerLost(id);
    p.ledger.emitEvent({ eventType: "runner.lost", initiativeId: "-", runnerId, payload: { runnerId, executionIds } });
  };
  app.addHook("onClose", async () => {
    p.remoteJobs.onLost = undefined;
    p.remoteJobs.tools.closeAll();
  });

  app.post<{ Params: { id: string; executionId: string } }>("/api/runners/:id/tools/:executionId", {
    bodyLimit: 18 * 1024,
    // This also captures foreign identities rejected in the access hook before the handler runs.
    onResponse: async (request, reply) => {
      if (reply.statusCode < 400 || request.studioIdentity?.role !== "runner") return;
      p.ledger.emitEvent({ eventType: "control-plane.operation", initiativeId: "-", runnerId: request.studioIdentity.runnerId,
        payload: { operation: "runner tool relay", outcome: "denied", status: reply.statusCode } });
    },
  }, async (request, reply) => {
    const { id, executionId } = request.params;
    const identity = request.studioIdentity;
    const deny = () => reply.code(403).send({ error: "runner tool request is outside its assigned scope" });
    if (identity?.role !== "runner" || identity.runnerId !== id ||
        p.store.state.runners[id]?.jobTransport !== "pull-v1") return deny();
    try {
      return p.remoteJobs.tools.handle(id, executionId, request.body) ?? deny();
    } catch { return deny(); }
  });
}
