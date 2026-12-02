import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT } from "../../../packages/common/fsutil.ts";
import { createPlatform } from "./platform.ts";
import { registerRoutes } from "./routes.ts";
import { installAccess, loadAccessConfig } from "./access.ts";

const host = process.env.DEVSTUDIO_HOST ?? "127.0.0.1";
const access = loadAccessConfig(host);
const platform = await createPlatform();
const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "warn" } });
if (access) installAccess(app, access, ({ identity, ...operation }) =>
  platform.ledger.emitEvent({ eventType: "control-plane.operation", initiativeId: "-",
    actor: { type: identity.role === "runner" ? "system" : "human", identity: identity.id },
    payload: { role: identity.role, ...operation } }));
await registerRoutes(app, platform);
const web = resolve(ROOT, "apps/studio-web/dist");
if (existsSync(web)) {
  await app.register(fastifyStatic, { root: web, prefix: "/" });
  app.setNotFoundHandler((req, reply) => req.url.startsWith("/api") ? reply.code(404).send({ error: "not found" }) : reply.sendFile("index.html"));
}
const port = Number(process.env.PORT ?? 8080);
const address = await app.listen({ host, port });
console.log(`SDLC Dev Studio control plane on ${address}  (data: ${platform.dataDir})`);
if (platform.reconciled.length) console.log("restart reconciliation:\n  " + platform.reconciled.join("\n  "));
