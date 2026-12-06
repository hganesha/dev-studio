import { registerCredentialRoutes } from "./runner-credentials.ts";
import { RPC_BODY_LIMIT } from "../../../packages/runner-transport/jobs.ts";
import { packageKey } from "../../../packages/persistence/store.ts";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Platform } from "./platform.ts";
import type { ExecutionEvidence, HarnessId, WorkPackage, EngineeringEvent, Platform as Plat } from "../../../packages/contracts/index.ts";
import { API_VERSION, EVENT_CATALOG, integrationLabels } from "../../../packages/contracts/index.ts";
import type { RkpScannerFinding, RkpScannerRunIndex, RunnerRegistration, RuntimeKind } from "../../../packages/contracts/index.ts";
import { estimateCapacity, WORKLOAD_PROFILES } from "../../../packages/execution-runtime/capacity.ts";
import { layerPlan } from "../../../packages/dependency-scheduler/scheduler.ts";
import { attentionList, deliveryView, summarizeAll, summarizeInitiative } from "../../../packages/workflow-runtime/summary.ts";
import { registerRunnerToolRoutes } from "./runner-tool-routes.ts";
import { registerPromptRoutes } from "./prompt-routes.ts";
import { registerEnvironmentRoutes } from "./environment-routes.ts";
import { registerScopeRoutes } from "./scope-routes.ts";
import { ScopeError } from "./scope.ts";
import { registerSkillRoutes } from "./skill-routes.ts";
import { registerHarnessIntegrationRoutes, steerExecution } from "./harness-integration-routes.ts"; // wave2-B3
import { steeringModes } from "./harness-integrations.ts"; // wave2-B3

const RUNNER_RUNTIMES = new Set<RuntimeKind>(["native", "docker", "vmss-docker", "dedicated-vm", "kubernetes", "remote"]);
const RUNNER_STATUSES = ["ready", "busy", "draining", "offline"];
const textList = (value: unknown): value is string[] => Array.isArray(value) && value.every(entry => typeof entry === "string" && !!entry.trim());
const nonnegative = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;

function validateRunner(r: RunnerRegistration) {
  if (!r || typeof r.runnerId !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(r.runnerId) ||
      !r.platform || !["darwin", "linux", "windows"].includes(r.platform.os) || !["amd64", "arm64"].includes(r.platform.architecture) ||
      !Array.isArray(r.runtimes) || !r.runtimes.length || !r.runtimes.every(runtime => RUNNER_RUNTIMES.has(runtime)) ||
      !r.capacity || ![r.capacity.cpu, r.capacity.memoryGB, r.capacity.diskGB, r.capacity.gpu ?? 0].every(nonnegative) ||
      r.capacity.iosSimulators !== undefined && (!Number.isSafeInteger(r.capacity.iosSimulators) || r.capacity.iosSimulators < 0) ||
      ![r.cachedImages, r.hardwareCapabilities, r.securityProfiles, r.networkProfiles].every(textList) ||
      !Array.isArray(r.installedComponents) || !r.installedComponents.every(c => c && typeof c.componentId === "string" && typeof c.version === "string") ||
      r.status !== undefined && !RUNNER_STATUSES.includes(r.status) ||
      r.poolId !== undefined && (typeof r.poolId !== "string" || r.poolId.length > 128) ||
      ![r.costPerHour ?? 0, r.provisioningSeconds ?? 0].every(nonnegative)) {
    throw new Error("invalid runner inventory");
  }
  if (r.integrationProbes !== undefined &&
      (!r.integrationProbes || typeof r.integrationProbes !== "object" || Array.isArray(r.integrationProbes) ||
       !Object.entries(r.integrationProbes).every(([id, probe]) => Object.hasOwn(integrationLabels, id) && probe &&
         typeof probe.ok === "boolean" && typeof probe.at === "string" && Number.isFinite(Date.parse(probe.at)) &&
         (probe.detail === undefined || typeof probe.detail === "string" && probe.detail.length <= 2048) &&
         (probe.version === undefined || typeof probe.version === "string" && probe.version.length <= 256)))) {
    throw new Error("invalid runner integration probes");
  }
}

// a ScopeError keeps its status and body (404 unknown project, 409 stale revision, 423 policy locked with the lock)
const err = (reply: FastifyReply, e: any, code = 400) => e instanceof ScopeError
  ? reply.code(e.status).send({ error: e.message, ...e.body }) : reply.code(code).send({ error: e?.message ?? String(e) });

/** Control plane APIs (§36). Long-running operations return identifiers with asynchronous status. */
export async function registerRoutes(app: FastifyInstance, p: Platform, localController = false) {
  const S = () => p.store.state;
  const wrap = (fn: (req: any, reply: FastifyReply) => any) => async (req: any, reply: FastifyReply) => { try { return await fn(req, reply); } catch (e) { return err(reply, e); } };
  await registerScopeRoutes(app, p); // first: its workspace and project checks cover every route below
  if (p.hosted) {
    const localOnly = new Set(["/api/local-folders/browse", "/api/repositories/register", "/api/demo/bootstrap", "/api/demo/preview",
      "/api/prompts/:id/export", "/api/plans/:id/packages/:pkg/publishing"]);
    app.addHook("preHandler", async (request, reply) => {
      if (request.method === "GET" || request.method === "HEAD") return;
      const route = request.routeOptions.url ?? "";
      if (localOnly.has(route)) return reply.code(403).send({ error: "This action requires a local controller. Import repositories through a GitHub App." });
      if (route === "/api/runners/register") {
        const worker = request.body as RunnerRegistration;
        if (request.studioIdentity?.role !== "runner" || worker?.jobTransport !== "pull-v1" || worker.platform?.os !== "linux" ||
            !Array.isArray(worker.runtimes) || worker.runtimes.length !== 1 || worker.runtimes[0] !== "docker") {
          return reply.code(403).send({ error: "Enroll a Linux Docker worker with its assigned runner credential." });
        }
      }
      if (route === "/api/integration/enqueue" || route === "/api/delivery/:id/publish") {
        const body = request.body as { strategy?: string } | undefined;
        if (body?.strategy === "local-commit") return reply.code(403).send({ error: "Choose a patch or GitHub App draft in hosted mode." });
      }
    });
  }
  registerCredentialRoutes(app, p, localController);
  await registerEnvironmentRoutes(app, p);
  await (await import("./github-routes.ts")).registerGitHubRoutes(app, p); // wave1-B5: GitHub App connections and bindings
  await (await import("./model-routes.ts")).registerModelRoutes(app, p); // wave2-B2: model connections and execution profiles
  await (await import("./tool-connections.ts")).registerToolConnectionRoutes(app, p); // wave3-B2: tool connections

  app.get("/api/settings/personal-github", async () => p.githubSettings());
  app.put("/api/settings/personal-github", wrap(async req => p.selectGitHub(req.body?.account)));

  // ── overview ──
  app.get("/api/overview", wrap(async req => {
    const s = S();
    return {
      edition: p.hosted ? "hosted" : "local-developer",
      ...(p.hosted && { browserSession: !!req.studioBrowserSession, readyWorkers: p.runnerInventory().filter(r => r.status === "ready" && !r.executionUnavailable).length }), apiVersion: API_VERSION, meta: s.meta, reconciled: p.reconciled,
      counts: { repositories: Object.keys(s.repositories).length, initiatives: Object.keys(s.initiatives).length, executions: Object.keys(s.executions).length, activeExecutions: p.engine.activeCount(), environments: Object.keys(s.environments).length, events: p.ledger.size, components: p.registry.list().length },
      harnesses: await p.harnessAvailability(), docker: p.dockerCaps, localRunner: p.local, registryRevision: p.registry.revision, supervisor: p.supervisor.name, network: p.factory.networkReadiness(),
    };
  }));

  // ── repositories ──
  app.get("/api/repositories", async () => Object.values(S().repositories).filter((r) => !r.internal).map((r) => ({ ...r, profile: S().profiles[r.id] ? { summary: S().profiles[r.id].summary, scenarios: S().profiles[r.id].strategy.scenarios, facts: S().profiles[r.id].facts.length, conflicts: S().profiles[r.id].conflicts.length } : null })));
  app.post("/api/repositories/register", wrap(async (req) => { const repo = await p.registerRepository(req.body.path, req.body.name, { readOnly: req.body.readOnly, restricted: req.body.restricted, projectId: req.body.projectId || undefined }); await p.inspectRepository(repo.id); return repo; }));
  app.post("/api/repositories/:id/inspect", wrap(async (req) => p.inspectRepository(req.params.id)));
  app.get("/api/repositories/:id/source-options", wrap(async (req) => p.repositorySourceOptions(req.params.id, req.query?.branch)));
  app.post("/api/local-folders/browse", wrap(async (req) => p.folders(req.body?.path)));
  app.get("/api/repositories/:id/profile", wrap(async (req, reply) =>
    S().profiles[req.params.id] ?? err(reply, "repository profile unavailable", 404)));
  app.post("/api/repositories/:id/snapshot", wrap(async (req) => p.snapshotRepository(req.params.id, !!req.body?.includeUncommitted)));
  app.get("/api/rkp/models", wrap(async (req) => {
    const role = req.studioIdentity?.role;
    return { ...await p.rkpModels(), canUseModels: !role || role === "approver" || role === "admin" };
  }));
  app.get("/api/repositories/:id/rkp", wrap(async (req) =>
    Object.values(S().repositoryKnowledge).filter(item => item.repositoryId === req.params.id).reverse()));
  app.post("/api/repositories/:id/rkp", wrap(async (req) => {
    const { branch, ...options } = req.body ?? {};
    return p.analyzeRepository(req.params.id, options, undefined, req.studioIdentity?.id, branch);
  }));
  app.get("/api/repositories/:id/rkp/:runId", wrap(async (req, reply) => {
    const item = S().repositoryKnowledge[req.params.runId];
    if (!item || item.repositoryId !== req.params.id) return err(reply, "RKP analysis not found", 404);
    return { analysis: item, summary: p.artifacts.getJson(item.summaryRef) };
  }));
  app.get("/api/repositories/:id/rkp/:runId/scanners", wrap(async (req, reply) => {
    const item = S().repositoryKnowledge[req.params.runId];
    if (!item || item.repositoryId !== req.params.id) return err(reply, "RKP analysis not found", 404);
    const index = item.scannersRef ? p.artifacts.getJson<RkpScannerRunIndex[]>(item.scannersRef) : null;
    return { runId: item.id, scanners: index?.map(entry => entry.scanner) ?? null };
  }));
  app.get("/api/repositories/:id/rkp/:runId/scanners/:scannerId", wrap(async (req, reply) => {
    const item = S().repositoryKnowledge[req.params.runId];
    if (!item?.scannersRef || item.repositoryId !== req.params.id) return err(reply, "Scanner evidence not found", 404);
    const index = p.artifacts.getJson<RkpScannerRunIndex[]>(item.scannersRef);
    const entry = index?.find(entry => entry.scanner.id === req.params.scannerId);
    if (!entry) return err(reply, "Scanner evidence not found", 404);
    const offset = Number(req.query?.offset ?? 0);
    const { kind, evidence, path } = req.query ?? {};
    if (!Number.isSafeInteger(offset) || offset < 0 || [kind, evidence, path].some(value => value !== undefined && typeof value !== "string")) {
      return err(reply, "Invalid scanner evidence filter");
    }
    const findings = p.artifacts.getJson<RkpScannerFinding[]>(entry.evidenceRef);
    if (!findings) return err(reply, "Scanner evidence not found", 404);
    const filtered = findings.filter(finding => (!kind || finding.kind === kind) &&
      (!evidence || finding.evidenceId === evidence) && (!path || finding.path === path));
    const pageSize = 50;
    return { runId: item.id, scanner: entry.scanner, kind: kind ?? "", offset, pageSize,
      total: filtered.length, findings: filtered.slice(offset, offset + pageSize) };
  }));
  app.post("/api/demo/bootstrap", wrap(async () => p.bootstrapFixtures()));
  app.post("/api/demo/preview", wrap(async (req) => p.runPreviewFixture(req.studioIdentity?.id)));

  // ── initiatives & plans ──
  app.get("/api/initiatives", async () => Object.values(S().initiatives).reverse());
  app.post("/api/initiatives", wrap(async (req) => p.createInitiative(req.body.title, req.body.objective ?? req.body.title,
    req.body.repositoryIds, req.body.workflow, req.body.checks, req.body.rkp, req.body.sources, req.body.target, req.body.decompose, req.body.projectId, req.studioIdentity)));
  app.post("/api/initiatives/:id/plan", wrap(async (req) => req.body?.evidenceRevision === undefined
    ? p.planInitiative(req.params.id, req.studioIdentity?.id, { planningVariant: req.body?.planningVariant })
    : p.revisePlanWithEvidence(req.params.id, req.body.evidenceRevision, req.studioIdentity?.id)));
  const summaryDeps = () => ({ state: S(), readiness: (id: string) => p.engine.readiness(id), interactions: (id: string) => p.engine.pendingInteractions(id),
    runners: () => p.runnerInventory(), events: (id: string) => p.ledger.query({ executionId: id }), // wave2-B5
    legacyCiPolling: p.githubCi.legacyPolling, // wave2-B1
    runnerLosses: () => p.ledger.query({ type: "runner.lost" }).flatMap(e => { // wave3: an attempt a pull runner lost keeps its item
      const { runnerId, executionIds } = (e.payload ?? {}) as { runnerId?: unknown; executionIds?: unknown };
      return typeof runnerId === "string" && Array.isArray(executionIds) ? [{ runnerId, at: e.timestamp, executionIds: executionIds.map(String) }] : [];
    }) });
  app.get("/api/initiatives/:id/summary", wrap(async (req) => summarizeInitiative(S().initiatives[req.params.id] ?? (() => { throw new Error("unknown initiative"); })(), summaryDeps())));
  // the Deliver tab's one read model: summary, group, batches and deliveries from the same snapshot
  app.get("/api/initiatives/:id/delivery", wrap(async (req) => deliveryView(S().initiatives[req.params.id] ?? (() => { throw new Error("unknown initiative"); })(),
    { ...summaryDeps(), repositoryName: (batch) => p.integration.repositoryName(batch) })));
  app.get("/api/summaries", wrap(async () => summarizeAll(summaryDeps())));
  app.get("/api/attention", wrap(async () => attentionList(summaryDeps())));
  const planView = (id: string) => {
    const plan = S().plans[id]; if (!plan) throw new Error("unknown plan");
    return { ...plan, layers: layerPlan(plan.packages), readiness: p.engine.readiness(id), states: Object.fromEntries(plan.packages.map((w) => [w.metadata.id, S().packageStates[packageKey(id, w.metadata.id)] ?? { state: "Planned" }])),
      executions: Object.values(S().executions).filter((e) => e.planId === id), modelTiers: p.plannedTiers(id) };
  };
  app.get("/api/plans/:id", wrap(async (req) => planView(req.params.id)));
  app.post("/api/plans/:id/approve", wrap(async (req) => {
    await p.refreshDocker();
    const plan = S().plans[req.params.id];
    let target = req.body?.executionTarget;
    if (plan && !plan.approved && p.managedPool) {
      const workspace = p.scope.workspaceOfTask(S().initiatives[plan.initiativeId]);
      const runnerId = await p.managedPool.ensureCapacity(workspace, target?.runnerId);
      target = { ...target, runnerId, runtime: target?.runtime ?? "docker" };
    }
    p.approvePlan(req.params.id, req.studioIdentity?.id ?? req.body?.by, target);
    return planView(req.params.id);
  }));
  // publishing a step's repository as a package: chosen before approval, never carries a credential value
  app.get("/api/plans/:id/packages/:pkg/publishing", wrap(async (req) => p.publishing(req.params.id, req.params.pkg)));
  app.put("/api/plans/:id/packages/:pkg/publishing", wrap(async (req) => p.setPublishing(req.params.id, req.params.pkg,
    { registry: req.body?.registry, tokenEnv: req.body?.tokenEnv || undefined, tag: req.body?.tag || undefined, repositories: req.body?.repositories }, req.studioIdentity?.id)));
  app.delete("/api/plans/:id/packages/:pkg/publishing", wrap(async (req) => p.setPublishing(req.params.id, req.params.pkg, null, req.studioIdentity?.id)));
  // a step's complexity picks its model tier; chosen before approval
  app.post("/api/plans/:id/packages/:pkg/complexity", wrap(async (req) => { p.setComplexity(req.params.id, req.params.pkg, req.body?.level, req.body?.reason, req.studioIdentity?.id); return planView(req.params.id); }));
  app.get("/api/settings/model-tiers", wrap(async () => p.modelTiers()));
  app.put("/api/settings/model-tiers", wrap(async (req) => p.setModelTiers(req.body?.table ?? null, req.studioIdentity?.id)));
  app.post("/api/plans/:id/contracts/approve", wrap(async (req) => p.approveContract(req.params.id, req.body.contract, req.studioIdentity?.id ?? req.body.by)));
  app.post("/api/packages/:id/dispatch", wrap(async (req) => p.engine.dispatch(req.body.planId, req.params.id, { harness: req.body.harness, approvals: req.body.approvals, network: req.body.network, runnerId: req.body.runnerId, brief: p.briefChoice(req.body.briefVariant, req.body.planId) })));
  app.post("/api/plans/:id/dispatch-ready", wrap(async (req) => {
    const out = [];
    const brief = p.briefChoice(req.body?.briefVariant, req.params.id);
    for (const r of p.engine.readiness(req.params.id).filter((x) => x.ready)) out.push(await p.engine.dispatch(req.params.id, r.packageId, { harness: req.body?.harness, network: req.body?.network, runnerId: req.body?.runnerId, brief }).catch((e) => ({ error: e.message, packageId: r.packageId })));
    return out;
  }));

  // ── environment factory ──
  const compileReq = (b: any) => {
    const repo = S().repositories[b.repositoryId]; if (!repo) throw new Error("repositoryId required");
    const profile = S().profiles[repo.id];
    let wp: WorkPackage | undefined;
    if (b.planId && b.workPackageId) wp = S().plans[b.planId]?.packages.find((x) => x.metadata.id === b.workPackageId);
    if (!wp) wp = {
      apiVersion: API_VERSION, kind: "WorkPackage", metadata: { id: "WP-PREVIEW", initiativeId: "-", revision: 1 },
      spec: { title: "Environment preview", type: b.wpType ?? "implementation", repositories: [{ id: repo.id, baseline: profile?.commitSha ?? "HEAD" }], objective: "preview", dependencies: [], scope: { writable: b.scope ?? ["**"], protected: [] },
        skills: b.skills ?? [], capabilities: b.capabilities ?? ["git.local", "studio.capabilities"], acceptance: [], execution: { preferredHarness: b.harness ?? "codex", fallbackHarnesses: [], maxAttempts: 1, timeoutMinutes: 60 }, delivery: { strategy: "integration-queue", approvalRequired: true } },
    };
    return { repositoryId: repo.id, profile, commit: profile?.commitSha ?? "HEAD", workPackage: wp, harness: (b.harness ?? wp.spec.execution.preferredHarness) as HarnessId, isolation: b.isolation, network: b.network, approvals: b.approvals, runnerId: b.runnerId, requiredRuntime: b.requiredRuntime, platform: b.platform as Plat | undefined, requireLive: !!b.requireLive, preferRuntime: b.preferRuntime, extra: b.extra };
  };
  app.post("/api/environments/compile", wrap(async (req) => { await p.refreshDocker(); return p.factory.compile(compileReq(req.body)); })); // compile & inspect without provisioning (§42)
  app.post("/api/environments/resolve", wrap(async (req) => { await p.refreshDocker(); const c = p.factory.compile(compileReq(req.body)); return { status: c.status, blockedReasons: c.blockedReasons, physicalPlan: c.physicalPlan }; }));
  app.post("/api/environments/provision", wrap(async (req) => p.engine.dispatch(req.body.planId, req.body.workPackageId, { harness: req.body.harness, approvals: req.body.approvals, network: req.body.network, runnerId: req.body.runnerId })));
  app.get("/api/environments", async () => Object.values(S().environments).reverse().map((e) => ({ environmentId: e.environmentId, state: e.state, revision: e.revision, workPackageId: e.workPackageId, executionId: e.executionId, digest: e.compiled?.lock?.environmentDigest, runtime: e.compiled?.physicalPlan?.runtime, runner: e.compiled?.physicalPlan?.runnerId, history: e.history, revisions: e.revisions })));
  app.get("/api/environments/:id", wrap(async (req) => S().environments[req.params.id] ?? Promise.reject(new Error("unknown environment"))));
  app.post("/api/environments/:id/expand", wrap(async (req) => {
    const env = S().environments[req.params.id]; if (!env?.executionId) throw new Error("environment has no active execution");
    return p.engine.expand(env.executionId, { executionId: env.executionId, environmentRevision: env.revision, operation: "environment.expand", requirement: { capability: req.body.capability, preferredComponent: req.body.preferredComponent, versionConstraint: req.body.versionConstraint, reason: req.body.reason ?? "requested from Environment Center", evidenceRef: req.body.evidenceRef } });
  }));

  // ── executions ──
  app.get("/api/executions", async () => Object.values(S().executions).sort((a, b) => b.startedAt.localeCompare(a.startedAt)));
  app.get("/api/executions/:id", wrap(async (req) => {
    const ex = S().executions[req.params.id]; if (!ex) throw new Error("unknown execution");
    const role = req.studioIdentity?.role;
    const approve = !role || role === "approver" || role === "admin";
    return { execution: ex, environment: ex.environmentId ? S().environments[ex.environmentId] : null, lease: ex.leaseId ? S().leases[ex.leaseId] : null, changeSet: ex.changeSetId ? S().changeSets[ex.changeSetId] : null, evidence: ex.evidenceRef ? p.artifacts.getJson(ex.evidenceRef) : null, report: ex.reportRef ? p.artifacts.getJson(ex.reportRef) : null, checkpoint: ex.checkpointRef ? { ...S().checkpoints[ex.checkpointRef], currentDiff: undefined, diffBytes: S().checkpoints[ex.checkpointRef]?.currentDiff.length } : null, events: p.ledger.query({ executionId: ex.executionId }), interactions: p.engine.pendingInteractions(ex.executionId), interactionPermissions: { approve, reply: approve || role === "operator" },
      steeringModes: steeringModes(ex) /* wave2-B3 */ };
  }));
  app.get("/api/executions/:id/preview", wrap(async (req, reply) => {
    const execution = S().executions[req.params.id];
    const preview = execution?.state === "Succeeded" && execution.evidenceRef
      ? p.artifacts.getJson<ExecutionEvidence>(execution.evidenceRef)?.preview?.artifact : undefined;
    const artifact = preview && p.artifacts.get(preview.uri);
    if (!artifact) return err(reply, "preview unavailable", 404);
    return reply.header("Cache-Control", "private, no-store").send({ document: artifact.toString("utf8") });
  }));
  // wave2-B3: steering names one of the choices the attempt's integration supports
  app.post("/api/executions/:id/steer", wrap(async (req) => steerExecution(p, req.params.id, req.body ?? {}, req.studioIdentity?.id)));
  app.post("/api/executions/:id/interactions/:requestId/reply", wrap(async (req) =>
    p.engine.respondToInteraction(req.params.id, req.params.requestId, { kind: "question", answers: req.body?.answers }, req.studioIdentity?.id)));
  app.post("/api/executions/:id/interactions/:requestId/approval", wrap(async (req) =>
    p.engine.respondToInteraction(req.params.id, req.params.requestId, { kind: "approval", decision: req.body?.decision }, req.studioIdentity?.id)));
  app.post("/api/executions/:id/cancel", wrap(async (req) => p.engine.cancel(req.params.id)));
  app.post("/api/executions/:id/resume", wrap(async (req) => p.engine.resume(req.params.id, req.body?.harness)));
  const sse = (req: any, reply: FastifyReply, filter: (e: EngineeringEvent) => boolean, replay: EngineeringEvent[]) => {
    reply.raw.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    for (const e of replay) reply.raw.write(`id: ${e.sequence}\ndata: ${JSON.stringify(e)}\n\n`);
    const on = (e: EngineeringEvent) => { if (filter(e)) reply.raw.write(`id: ${e.sequence}\ndata: ${JSON.stringify(e)}\n\n`); };
    p.ledger.on("event", on);
    const ka = setInterval(() => reply.raw.write(": keepalive\n\n"), 15_000);
    req.raw.on("close", () => { p.ledger.off("event", on); clearInterval(ka); });
  };
  app.get("/api/executions/:id/events", (req: any, reply) => sse(req, reply, (e) => e.executionId === req.params.id, p.ledger.query({ executionId: req.params.id })));
  app.get("/api/events/stream", (req: any, reply) => {
    const visible = p.scope.eventVisible(req.studioIdentity); // only events of the identity's Studio workspaces
    return sse(req, reply, visible, p.ledger.query({ after: Number(req.headers["last-event-id"] ?? req.query.after ?? p.ledger.cursor), limit: 0 }).filter(visible));
  });
  app.get("/api/events", async (req: any) => ({ catalog: EVENT_CATALOG, events: p.ledger.query({ limit: Number(req.query.limit ?? 300), type: req.query.type, initiativeId: req.query.initiativeId }) }));

  // ── integration & delivery ──
  app.post("/api/integration/enqueue", wrap(async (req) => {
    if (p.hosted && req.body && req.body.strategy === undefined) req.body.strategy = "patch-bundle";
    const ini = req.body.initiativeId as string;
    const planId = req.body.planId ?? S().initiatives[ini]?.planId;
    const plan = S().plans[planId];
    if (!plan || plan.initiativeId !== ini) throw new Error("initiative has no matching plan");
    const queued = Object.values(S().executions).filter(e => e.planId === planId && e.state === "Succeeded" &&
      S().packageStates[packageKey(e.planId, e.workPackageId)]?.state === "IntegrationQueued" && e.changeSetId);
    const latest = new Map<string, string>();
    for (const e of queued.sort((a, b) => a.attempt - b.attempt)) latest.set(e.workPackageId, e.changeSetId!);
    const groups = new Map<string, string[]>();
    const add = (repo: string, change: string) => { if (!req.body.repositoryId || req.body.repositoryId === repo) groups.set(repo, [...(groups.get(repo) ?? []), change]); };
    for (const [id, change] of latest) {
      // a step that ran in a shared workspace is delivered as one change per repository it changed
      const parts = Object.values(S().changeSets).filter(c => c.derivedFrom === change && c.repositoryId);
      if (parts.length) for (const part of parts) add(part.repositoryId!, part.id);
      else add(plan.packages.find(w => w.metadata.id === id)!.spec.repositories[0].id, change);
    }
    if (!groups.size) throw new Error("no verified change sets awaiting integration");
    const batches = [...groups.values()].map(changes => p.integration.enqueue(ini, changes));
    const record = (batch: typeof batches[number], e: Error) => p.store.mutate(() => {
      batch.steps.push({ step: "publish", ok: false, detail: e.message, at: new Date().toISOString() });
    });
    if (batches.length > 1) {
      // repositories are delivered all-or-nothing: checked together, published together, undone together
      p.integration.group(ini, batches.map(b => b.id), req.body.strategy);
      void p.integration.processGroup(ini, batches.map(b => b.id), req.body.strategy).catch(e => record(batches[0], e));
    } else {
      void p.integration.process(batches[0].id, req.body.strategy).catch(e => record(batches[0], e));
    }
    return batches.length === 1 ? batches[0] : batches;
  }));
  app.get("/api/integration/batches", async () => Object.values(S().batches).reverse());
  app.get("/api/integration/groups", async () => Object.values(S().deliveryGroups).reverse().map(group => ({ ...group,
    batches: group.batchIds.flatMap(id => S().batches[id] ? [{ id, state: S().batches[id].state, repository: p.integration.repositoryName(S().batches[id]) }] : []) })));
  app.post("/api/delivery/:id/publish", wrap(async (req) => {
    const batch = S().batches[req.params.id];
    const group = batch?.groupId ? S().deliveryGroups[batch.groupId] : undefined;
    // a batch that belongs to a group is never published on its own: retrying it retries the whole group
    if (group) {
      const done = p.integration.processGroup(group.initiativeId, group.batchIds, req.body?.strategy ?? group.strategy);
      void done.catch(() => undefined);
      return group;
    }
    return p.integration.process(req.params.id, req.body?.strategy);
  }));
  app.get("/api/deliveries", async () => Object.values(S().deliveries).reverse());

  // ── runners, capacity, registry, governance ──
  app.get("/api/runners", async () => { await p.refreshDocker(); return { runners: p.runnerInventory(), leases: Object.values(S().leases).reverse().slice(0, 50), profiles: WORKLOAD_PROFILES }; });
  // runner daemon protocol (§19): register → heartbeat → drain → offline
  app.post("/api/runners/register", wrap(async (req, reply) => {
    const r = req.body as RunnerRegistration;
    validateRunner(r);
    if (req.studioIdentity?.poolId && req.studioIdentity.poolId !== (r.poolId || "daemon")) return err(reply, "runner is assigned to another pool", 403);
    if (p.managedPool && (req.studioIdentity?.role !== "runner" || !r.runnerId.startsWith("vm-") ||
        r.poolId !== p.managedPool.policy.poolId || r.managedImages !== true)) throw new Error("managed worker enrollment required");
    if (r.runnerId === p.local.runnerId || r.runnerId === p.local.runnerId + "-docker") throw new Error("runnerId collides with the in-process local runner");
    if (r.poolId === "local") throw new Error("daemon registration cannot claim the local runner pool");
    const rec: RunnerRegistration = { ...r, declaredOnly: false,
      jobTransport: req.studioIdentity?.role === "runner" && r.jobTransport === "pull-v1" ? "pull-v1" : undefined,
      status: r.status ?? "ready", lastHeartbeat: new Date().toISOString(), poolId: r.poolId || "daemon" };
    p.store.mutate((s) => { s.runners[r.runnerId] = rec; });
    p.ledger.emitEvent({ eventType: "runner.registered", initiativeId: "-", runnerId: r.runnerId, payload: { platform: r.platform, runtimes: r.runtimes, components: r.installedComponents?.length ?? 0, via: "runner-daemon" } });
    return { ok: true, heartbeatSeconds: 10 };
  }));
  app.post("/api/runners/:id/heartbeat", wrap(async (req, reply) => {
    const r = S().runners[req.params.id]; if (!r || r.poolId === "local") return err(reply, "unknown runner — re-register", 404);
    const status = req.body?.status ?? (r.status === "offline" ? "ready" : r.status);
    if (!RUNNER_STATUSES.includes(status)) throw new Error("invalid runner status");
    p.store.mutate(() => { r.lastHeartbeat = new Date().toISOString(); r.status = status; });
    p.ledger.emitEvent({ eventType: status === "draining" ? "runner.draining" : status === "offline" ? "runner.offline" : "runner.heartbeat", initiativeId: "-", runnerId: r.runnerId, payload: { status, load: req.body?.load } });
    return { ok: true, status };
  }));
  const jobOwner = (req: any) => req.studioIdentity?.role === "runner" && req.studioIdentity.runnerId === req.params.id &&
    (!req.studioIdentity.poolId || req.studioIdentity.poolId === S().runners[req.params.id]?.poolId) &&
    S().runners[req.params.id]?.jobTransport === "pull-v1";
  app.post("/api/runners/:id/jobs/claim", wrap(async (req, reply) => {
    if (!jobOwner(req)) return err(reply, "runner job transport is not assigned to this identity", 403);
    return p.remoteJobs.claim(req.params.id, req.body?.epoch, req.body?.jobVersion, req.studioIdentity);
  }));
  app.post("/api/runners/:id/jobs/:jobId/objects", wrap(async (req, reply) => {
    if (!jobOwner(req)) return err(reply, "runner job transport is not assigned to this identity", 403);
    return p.remoteJobs.transfer(req.params.id, req.params.jobId, req.body?.epoch, req.body, req.studioIdentity);
  }));
  app.post("/api/runners/:id/jobs/:jobId/complete", { bodyLimit: RPC_BODY_LIMIT }, wrap(async (req, reply) => {
    if (!jobOwner(req)) return err(reply, "runner job transport is not assigned to this identity", 403);
    const { epoch, result } = req.body ?? {};
    if (typeof epoch !== "string" || !result || typeof result.ok !== "boolean" ||
        !result.ok && typeof result.error !== "string") return err(reply, "invalid runner job result");
    if (!p.remoteJobs.complete(req.params.id, req.params.jobId, epoch, result, req.studioIdentity)) return err(reply, "stale or unassigned runner job", 409);
    return { ok: true };
  }));
  app.post("/api/capacity/estimate", wrap(async (req) => estimateCapacity(req.body)));
  app.get("/api/harnesses", wrap(async (req) => p.harnessAvailability(req.query?.refresh === "1")));
  app.get("/api/registry/components", async () => ({ revision: p.registry.revision, components: p.registry.list(), audit: p.registry.audit }));
  app.get("/api/registry/skills", async () => p.registry.listSkills());
  app.get("/api/registry/scanners", wrap(async () => p.rkpScanners()));
  app.post("/api/registry/components/propose", wrap(async (req) => p.registry.propose(req.body.component, req.studioIdentity ? { type: "human", identity: req.studioIdentity.id } : req.body.actor ?? { type: "agent", identity: "unknown" })));
  app.post("/api/registry/components/:id/transition", wrap(async (req) => p.registry.transition(req.params.id, req.body.to, req.studioIdentity ? { type: "human", identity: req.studioIdentity.id } : req.body.actor ?? { type: "human", identity: "studio-user" })));
  app.get("/api/policy", async () => p.policy);
  app.get("/api/artifacts/:hex", wrap(async (req, reply) => { const b = /^[a-f0-9]{64}$/.test(req.params.hex) ? p.artifacts.get(req.params.hex) : null; if (!b) return err(reply, "not found", 404); reply.type("text/plain").send(b); }));
  app.post("/api/gc", wrap(async () => ({ removed: await p.gc() })));
  registerRunnerToolRoutes(app, p);
  registerPromptRoutes(app, p);
  registerSkillRoutes(app, p); // wave1-B3
  registerHarnessIntegrationRoutes(app, p); // wave2-B3
}
