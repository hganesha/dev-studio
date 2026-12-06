import type { FastifyInstance } from "fastify";
import type { WorkerPool } from "../../../packages/managed-runtime/pool.ts";

/** This single route accepts a VM attestation before the daemon has a bearer token.
 * The one-use nonce and returned ticket must never enter the audit log or RPC cache. */
export async function registerEnrollment(app: FastifyInstance, pool?: WorkerPool) {
  await app.register(async ingress => {
    ingress.post<{ Body: { proof?: string; nonce?: string } }>("/api/runners/enroll", { bodyLimit: 32 * 1024 }, async (req, reply) => {
      reply.header("cache-control", "no-store");
      if (!pool) return reply.code(404).send({ error: "managed enrollment is disabled" });
      if (req.headers.origin || req.headers["sec-fetch-site"]) return reply.code(403).send({ error: "worker enrollment requires a daemon" });
      const { nonce, proof } = req.body ?? {};
      if (!nonce && !proof) {
        try { return pool.challenge(); }
        catch { return reply.code(429).send({ error: "too many enrollment requests" }); }
      }
      if (typeof nonce === "string" && typeof proof === "string") {
        const grant = await pool.enroll(proof, nonce);
        if (grant) return grant;
      }
      return reply.code(403).send({ error: "invalid, expired or unassigned worker proof" });
    });
  });
}
