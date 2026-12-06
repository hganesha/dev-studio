import { tenantHost, type Tenant } from "../../../packages/hosting/tenant.ts";
import { databaseProfile, PostgresPersistence } from "../../../packages/persistence/postgres.ts";
import Fastify, { LogController } from "fastify";
import fastifyStatic from "@fastify/static";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { once } from "node:events";
import { ROOT } from "../../../packages/common/fsutil.ts";
import { STARTUP_VERSION, type ControllerReady, type LocalSession } from "../../../packages/desktop-host/startup.ts";
import { createPlatform } from "./platform.ts";
import { registerRoutes } from "./routes.ts";
import { installAccess, installLoopbackAccess, loadAccessConfig } from "./access.ts";
import { installSignIn, loadOidc } from "./hosted-sign-in.ts";
import { claimProfile } from "./profile-lock.ts";
import { registerEnrollment } from "./managed-enrollment.ts";
import { webhookIngress } from "./github-webhook-ingress.ts";

interface StartupOptions { tenant?: Tenant; onDatabaseLoss?: () => void; host: string; port: number; dataDir: string; hosted?: boolean; desktop?: boolean; secretsKey?: Buffer }

async function closeListener(server: Server) {
  if (!server.listening) return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections(); // includes the Studio's long-lived event streams
  await closed;
}

export async function startController({ tenant, host, port, dataDir, hosted = false, desktop = false, secretsKey, onDatabaseLoss }: StartupOptions): Promise<LocalSession> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Choose a port between 0 and 65535.");
  if (desktop && host !== "127.0.0.1") throw new Error("Desktop startup requires IPv4 loopback.");
  if (!tenant && existsSync(resolve(dataDir, ".tenant-binding"))) throw Error("Start this profile through its tenant installation.");
  const access = loadAccessConfig(host);
  const databaseFile = desktop ? undefined : process.env.DEVSTUDIO_POSTGRES_FILE;
  if (tenant && (!hosted || databaseFile || host !== "127.0.0.1" || port !== tenant.port || access?.origin !== "https://" + tenant.host)) {
    throw Error("Tenant startup requires its dedicated hosted loopback listener and HTTPS origin.");
  }
  if (databaseFile && !access) throw Error("PostgreSQL startup requires an authenticated controller.");
  if (!databaseFile && databaseProfile(dataDir)) throw Error("This profile requires DEVSTUDIO_POSTGRES_FILE.");
  let database: PostgresPersistence | undefined;
  let ownershipTimer: NodeJS.Timeout | undefined;
  if (hosted && (desktop || !access?.origin?.startsWith("https://"))) {
    throw new Error("Hosted mode requires DEVSTUDIO_AUTH_FILE, an HTTPS DEVSTUDIO_PUBLIC_ORIGIN and server startup.");
  }
  const client = hosted ? await loadOidc() : undefined;
  if (!client && access?.credentials.some(c => c.oidcSubject)) throw new Error("OIDC grants require a configured hosted OIDC client.");
  let accepting = false;
  let platform: Awaited<ReturnType<typeof createPlatform>> | undefined;
  // wave2-B1: GitHub's signed webhooks arrive on their own narrow ingress, in front of the Studio API and its access checks
  const githubWebhooks = webhookIngress(() => platform?.githubCi);
  // Reserve the actual listening socket before opening any state or reconciling attempts.
  // During initialization, even a guessed URL cannot dispatch work.
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? "warn" },
    logController: new LogController({ disableRequestLogging: hosted }),
    serverFactory: handler => createServer((req, res) => {
      // Check the public authority before every handler, including signed webhooks and sign-in.
      if (tenant && !tenantHost(req, tenant.host)) { res.writeHead(421, { connection: "close" }).end(); return; }
      if (accepting && (!database || database.healthy)) { if (!githubWebhooks(req, res)) handler(req, res); }
      else res.writeHead(503, { "retry-after": "1" }).end("Studio is starting or stopping.");
    }),
  });
  const server = app.server;
  const claim = await claimProfile(dataDir, desktop);
  if (claim.kind === "attached") {
    if (access && claim.session.ready.access !== "authenticated") {
      throw new Error("This profile is already running without authentication. Stop it before changing access settings.");
    }
    return { ...claim.session, ownership: "attached" };
  }

  const owner = claim;
  try {
    const web = resolve(ROOT, "apps/studio-web/dist");
    const hasWeb = existsSync(resolve(web, "index.html"));
    if (desktop && !hasWeb) throw new Error("Build the Studio UI with npm run build:web before starting a desktop profile.");
    const listening = once(server, "listening");
    server.listen({ port, host });
    await listening;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener.");
    const origin = `http://${address.family === "IPv6" ? "[" + address.address + "]" : address.address}:${address.port}`;
    if (databaseFile) database = new PostgresPersistence(dataDir, databaseFile);
    const studio = platform = await createPlatform({
      database, workspaceLimitsFile: !desktop && access ? process.env.DEVSTUDIO_WORKSPACE_LIMITS_FILE : undefined,
      dataDir, secretsKey, hosted, tenant, desktopTargets: desktop, desktopGitHub: !access,
      // wave2-B1: without a public address no webhook arrives, so open drafts' CI is polled through the App (0 turns it off)
      github: { ciPollMs: Math.max(0, Number(process.env.DEVSTUDIO_GITHUB_CI_POLL_SECONDS ?? 60)) * 1000 },
    });
    if (access && client) installSignIn(app, access, client);
    await registerEnrollment(app, studio.managedPool);
    if (access) installAccess(app, access, ({ identity, ...operation }) =>
      studio.ledger.emitEvent({ eventType: "control-plane.operation", initiativeId: "-",
        actor: { type: identity.role === "runner" ? "system" : "human", identity: identity.id },
        payload: { role: identity.role, ...operation } }), studio.managedPool?.authenticate.bind(studio.managedPool));
    else installLoopbackAccess(app);

    const activeRequests = new Set<unknown>();
    app.addHook("onRequest", async req => {
      // Event streams stay open while idle and can be closed when the host stops.
      if (!["GET", "HEAD"].includes(req.method)) activeRequests.add(req);
    });
    app.addHook("onResponse", async req => { activeRequests.delete(req); });
    app.addHook("onRequestAbort", async req => { activeRequests.delete(req); });

    const ready: ControllerReady = {
      version: STARTUP_VERSION, instanceId: randomUUID(), status: "ready",
      access: access ? "authenticated" : "loopback",
      backend: { os: studio.local.platform.os, arch: studio.local.platform.architecture },
      capabilities: { web: hasWeb, native: !hosted, docker: studio.dockerCaps.available,
        harnesses: studio.local.installedComponents.filter(c => c.componentId.startsWith("harness.")).map(c => c.componentId.slice(8)) },
    };
    app.get("/api/startup", async (_req, reply) => reply.header("cache-control", "no-store").send(ready));
    await registerRoutes(app, studio, !access && ["127.0.0.1", "::1", "localhost"].includes(host));
    // Keep the authenticated controller's private, no-store header on static responses.
    if (hasWeb) {
      await app.register(fastifyStatic, { root: web, prefix: "/", cacheControl: !access });
      app.setNotFoundHandler((req, reply) => req.url.startsWith("/api") ? reply.code(404).send({ error: "not found" }) : reply.sendFile("index.html"));
    } else if (existsSync(resolve(web, "api-docs/index.html"))) {
      // In Vite development the controller serves the docs through the existing /api proxy.
      await app.register(fastifyStatic, { root: resolve(web, "api-docs"), prefix: "/api-docs", redirect: true, cacheControl: !access });
    }
    await app.ready();
    const receipt = { mode: "local" as const, origin, api: origin + "/api", ready };
    if (database) {
      ownershipTimer = setInterval(() => {
        try { database!.ping(); }
        catch {
          clearInterval(ownershipTimer);
          accepting = false;
          studio.stopHeartbeat();
          server.closeAllConnections();
          console.error("Database ownership lost. Studio has stopped accepting requests.");
          onDatabaseLoss?.();
        }
      }, 5000).unref();
    }
    accepting = true;
    owner.publish(receipt, !hosted && hasWeb && (host === "127.0.0.1" || host === "::1" || host === "localhost"));

    let closing: Promise<void> | undefined;
    function shutdown() {
      if (closing) return closing;
      if (activeRequests.size || studio.engine.activeCount()) {
        return Promise.reject(new Error("Studio has active work. Finish or cancel it, then retry shutdown."));
      }
      accepting = false;
      owner.withdraw();
      closing = (async () => {
        await closeListener(server);
        try {
          await studio.groupsResumed;
          await app.close();
        } finally {
          clearInterval(ownershipTimer);
          studio.stopHeartbeat();
          try { database?.close(); } finally { owner.release(); }
        }
      })();
      return closing;
    }
    if (studio.reconciled.length) console.error("restart reconciliation:\n" + studio.reconciled.join("\n"));
    return { ...receipt, ownership: "started", shutdown };
  } catch (error) {
    await closeListener(server);
    clearInterval(ownershipTimer);
    platform?.stopHeartbeat();
    try { database?.close(); } finally { owner.release(); }
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      throw new Error(`Port ${port} is in use. Choose another port or stop the application using it.`);
    }
    throw error;
  }
}

/** The foreground owner handles signals. An attached or hosted client has no stop authority. */
export function supervise(session: LocalSession) {
  if (!session.shutdown) return;
  const stop = async () => {
    try {
      await session.shutdown!();
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
    } catch (e) { console.error((e as Error).message); }
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
