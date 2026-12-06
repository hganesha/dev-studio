import type { IncomingMessage, ServerResponse } from "node:http";
import { WEBHOOK_BODY_LIMIT, type GitHubCi } from "../../../packages/github-app/ci.ts";

/**
 * wave2-B1: GitHub's webhook ingress (docs/github-integration-plan.md §4 and §6). It sits in front of the Studio API, not inside
 * it: one path, POST only, JSON only, a bounded raw body, and the HMAC signature check before anything else is believed. The
 * Studio sign-in, role gate and workspace checks never apply here because this ingress serves nothing but `receive`, and they
 * still apply to every Studio route, because no Studio route is reachable through it.
 */
export const WEBHOOK_PATH = "/api/github/webhooks";

export function webhookIngress(ci: () => GitHubCi | undefined) {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const path = (req.url ?? "").split("?")[0];
    if (path !== WEBHOOK_PATH && path !== `${WEBHOOK_PATH}/`) return false;
    const send = (status: number, body: Record<string, unknown>) => {
      if (res.headersSent) return;
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(JSON.stringify(body));
    };
    const target = ci();
    if (!target) { send(503, { error: "Studio is starting." }); return true; }
    if (req.method !== "POST") { res.setHeader("allow", "POST"); send(405, { error: "GitHub webhooks are POSTed." }); return true; }
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) { send(415, { error: "Set the webhook's content type to application/json." }); req.resume(); return true; }
    const chunks: Buffer[] = [];
    let size = 0, over = false;
    const tooLarge = () => { over = true; chunks.length = 0; send(413, { error: "The delivery is larger than Studio accepts." }); };
    if (Number(req.headers["content-length"] ?? 0) > WEBHOOK_BODY_LIMIT) tooLarge();
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      // past the limit nothing more is kept; the rest is read and dropped so the sender sees the answer, up to twice the limit
      if (over) { if (size > 2 * WEBHOOK_BODY_LIMIT) req.destroy(); return; }
      if (size > WEBHOOK_BODY_LIMIT) { tooLarge(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (over) return;
      try {
        const reply = target.receive({ headers: req.headers, body: Buffer.concat(chunks) });
        send(reply.status, reply.body);
      } catch {
        send(500, { error: "Studio could not store the delivery; GitHub will show it as failed and it can be redelivered." });
      }
    });
    req.on("error", () => send(400, { error: "The delivery could not be read." }));
    return true;
  };
}
