import { nativePlatform } from "../../../packages/common/platform.ts";
import { CloudStore } from "../../../packages/persistence/cloud-store.ts";
import { WorkspaceObjects } from "../../../packages/artifact-store/workspace-objects.ts";
import { createRunnerCredentials } from "./runner-credentials.ts";
import { SERVICE_RESERVATION, WORKFLOWS, type Workflow, type WorkflowChecks } from "../../../packages/contracts/index.ts";
import { createManagedRuntime } from "../../../packages/managed-runtime/controller.ts";
import { validateChecks } from "../../../packages/verification-engine/workflows.ts";
import { validateRehearsalInventory } from "../../../packages/verification-engine/rehearsal-inventory.ts";
import { packageKey } from "../../../packages/persistence/store.ts";
import { cpSync, existsSync, mkdirSync, writeFileSync, appendFileSync, realpathSync, readFileSync, statSync } from "node:fs";
import { resolve, basename } from "node:path";
import type { HarnessId, Initiative, PlanEvidenceRevision, PlanEvidenceSource, Repository, RepositoryKnowledge, RepositorySnapshot, RkpOptions, RkpScannerFinding,
  RkpScannerRunIndex, RunnerRegistration, RuntimeKind, RuntimeAdapter, HarnessCapabilities } from "../../../packages/contracts/index.ts";
import { DATA_DIR, ROOT, ensureDir, checkedGit, git, run } from "../../../packages/common/fsutil.ts";
import { matchesAny } from "../../../packages/common/glob.ts";
import { validateTarget } from "../../../packages/integration-engine/registry.ts";
import { digestOf, newId, nowIso } from "../../../packages/common/canonical.ts";
import { OperationalStore } from "../../../packages/persistence/store.ts";
import { EventLedger } from "../../../packages/evidence-ledger/ledger.ts";
import { ArtifactStore } from "../../../packages/artifact-store/cas.ts";
import { ImageIndex } from "../../../packages/environment-factory/image-materializer.ts";
import { ComponentRegistry } from "../../../packages/environment-factory/component-registry.ts";
import { EnvironmentFactory } from "../../../packages/environment-factory/index.ts";
import { discoverLocalRunner, declaredRunners } from "../../../packages/environment-factory/runner-registry.ts";
import { loadPolicy } from "../../../packages/policy-engine/policy.ts";
import { LeaseManager } from "../../../packages/execution-runtime/lease-manager.ts";
import { WorkspaceManager } from "../../../packages/workspace-manager/workspace.ts";
import { WorkflowEngine } from "../../../packages/workflow-runtime/engine.ts";
import { createTreeVerifier } from "../../../packages/verification-engine/runtime.ts";
import { GitHubPublisher } from "../../../packages/integration-engine/github.ts";
import { DesktopGitHubPublisher, PersonalGitHub } from "../../../packages/integration-engine/personal-github.ts";
import { createGitHubService, GitHubAppPublisher, RoutingPublisher, type GitRunner } from "../../../packages/github-app/index.ts";
import { createGitHubCi } from "../../../packages/github-app/ci.ts"; // wave2-B1
import { createGitHubMerge } from "../../../packages/github-app/merge.ts"; // wave3-B1
import { IntegrationEngine } from "../../../packages/integration-engine/integration.ts";
import { HeuristicSupervisor, finalizePlan, approvedPlanDigest } from "../../../packages/planning-engine/supervisor.ts";
import { ModelSupervisor } from "../../../packages/planning-engine/model-supervisor.ts";
import { HarnessPlanProposer, type PlanProposer } from "../../../packages/planning-engine/plan-proposer.ts";
import { DEFAULT_MODEL_TIERS, TIER_SUPPORT, effectiveTierTable, isComplexity, resolveTier, validateTierTable, withProfileTiers } from "../../../packages/planning-engine/model-tiers.ts";
import { scanRepository } from "../../../packages/repository-intelligence/scanner.ts";
import { createSnapshot } from "../../../packages/repository-intelligence/snapshot.ts";
import { RkpCompiler, usesRkpModels, validateRkpOptions } from "../../../packages/repository-intelligence/rkp.ts";
import { branchName, browseLocalFolders, sourceOptions, taskSelections } from "../../../packages/repository-intelligence/selection.ts";
import { probeHarnessIntegrations } from "../../../packages/runner-transport/integration-probes.ts";
import { createHarnessRegistry, integrationChoice, resolveHarnessAdapter } from "../../../adapters/harness-common/registry.ts";
import { keepLockedBundles } from "../../../packages/skills/lock.ts";
import { applySkillProfiles } from "../../../packages/skills/profile.ts"; // wave2-B4
import { NativeRuntimeAdapter } from "../../../adapters/runtime-native/index.ts";
import { DockerRuntimeAdapter } from "../../../adapters/runtime-docker/index.ts";
import { RunnerJobs } from "../../../packages/runner-transport/jobs.ts";
import { PullRuntimeAdapter } from "../../../adapters/runtime-remote/transport.ts";
import { RemoteRuntimeAdapter } from "../../../adapters/runtime-remote/index.ts";
import { PromptStore, type ResolvedPrompt } from "../../../packages/prompts/index.ts";
import { SecretStore, defaultSecretsKeyFile, type SecretKind } from "../../../packages/persistence/secrets.ts";
import { tokenVariable } from "../../../packages/integration-engine/registry.ts";
import { createEnvironmentService } from "./environments.ts";
import { environmentFor } from "../../../packages/environment-factory/run-environments.ts";
import { createScopeService } from "./scope.ts";
import { HARNESS_IDS } from "./harness-integrations.ts"; // wave2-B3
import { createModelConnectionService } from "./model-connections.ts"; // wave2-B2
import { createPlannerRouteService } from "./planner-route.ts"; // wave3-B3
import { createToolConnectionService } from "./tool-connections.ts"; // wave3-B2
import { canSee, type Identity } from "./access.ts";

import type { Tenant } from "../../../packages/hosting/tenant.ts";
import { tenantAdmission, workspaceAdmission } from "../../../packages/persistence/workspace-limits.ts";
import type { PostgresPersistence } from "../../../packages/persistence/postgres.ts";

export type Platform = Awaited<ReturnType<typeof createPlatform>>;

/** Local developer edition composition root (§45): SQLite-equivalent store, local CAS, native/Docker runners. */
export async function createPlatform(opts: { tenant?: Tenant; workspaceLimitsFile?: string; database?: PostgresPersistence;
  hosted?: boolean; desktopTargets?: boolean; desktopGitHub?: boolean; dataDir?: string; reconcile?: boolean; rkpEnvironment?: NodeJS.ProcessEnv;
  /** where model-assisted plans come from; installed harnesses by default (tests pass a fake) */
  planProposer?: PlanProposer;
  /** the key that encrypts environment and runner secrets; outside the data directory (DEVSTUDIO_SECRETS_KEY_FILE by default) */
  secretsKeyFile?: string;
  /** Desktop hosts may supply the profile key directly from their OS credential store. */
  secretsKey?: Buffer;
  /** the named secrets this server knows (SECRET_NAMES by default; tests add a kind that opts in to runner checks) */
  secretKinds?: Record<string, SecretKind>;
  /** wave1-B5: GitHub's REST API and git by default; tests pass fixture HTTP and Git transports (no live GitHub) */
  github?: { fetcher?: typeof fetch; git?: GitRunner; now?: () => number;
    /** wave2-B1: poll tracked drafts' CI this often (0 or unset: only on demand; the controller sets it) and whether the server token may poll */
    ciPollMs?: number; legacyPolling?: boolean };
  /** wave2-B2: the model providers' APIs for connection probes; tests pass a fixture fetcher (no live provider calls) */
  modelFetcher?: typeof fetch } = {}) {
  const hosted = opts.hosted === true;
  if (opts.tenant && (!hosted || opts.database || opts.workspaceLimitsFile)) throw Error("Tenant requires a dedicated hosted file store and installation quota");
  const dataDir = opts.dataDir ?? DATA_DIR;
  ensureDir(dataDir);
  const store = new OperationalStore(dataDir, opts.database);
  const ledger = new EventLedger(dataDir, store);
  const artifacts = new ArtifactStore(dataDir);
  const rkpCompiler = new RkpCompiler(dataDir, artifacts, opts.rkpEnvironment);
  const registry = new ComponentRegistry(undefined, dataDir);
  // prompt revisions saved in the Studio (docs/prompt-plan.md §3.3); the seeds stay in git under registries/prompts
  const prompts = new PromptStore(resolve(dataDir, "prompts.json"), undefined, opts.database);
  // environment and runner secrets (item 7.4): encrypted in their own file, under a key kept outside the data directory
  const cloud = opts.desktopTargets ? undefined : CloudStore.fromEnvironment();
  const secrets = new SecretStore(dataDir, opts.secretsKeyFile ?? defaultSecretsKeyFile(), opts.secretKinds, opts.secretsKey ?? await cloud?.key());
  await cloud?.bindSecrets(secrets);
  // Studio workspaces, projects and scoped settings (wave 1, B2)
  const scope = createScopeService({ store, ledger, prompts, skills: id => registry.skill(id) /* wave2-B4 */,
    harnessSeed: () => Object.fromEntries(HARNESS_IDS.flatMap(id => { const seed = registry.get("harness." + id)?.spec.harnessSettings; return seed ? [[id, seed]] : []; })) }); // wave2-B3
  // wave2-B2: model connections (keys in the secret store) and execution profiles
  const models = createModelConnectionService({ store, ledger, secrets, scope, fetcher: opts.modelFetcher });
  const toolConnections = createToolConnectionService({ store, ledger, // wave3-B2
    verifyInstallation: (connectionId, installationId, o) => github.verifyInstallation(connectionId, installationId, o) });
  const policy = loadPolicy("default");
  const harnesses = createHarnessRegistry();
  const docker = new DockerRuntimeAdapter(artifacts);
  const dockerCaps: Awaited<ReturnType<typeof docker.discover>> = hosted
    ? { runtime: "docker", platform: nativePlatform(), available: false, isolation: [], reason: "Hosted controllers delegate execution to a worker." }
    : await docker.discover();
  const objects = new WorkspaceObjects(dataDir, Date.now, cloud);
  const remoteJobs = new RunnerJobs(objects, id => scope.scopesOf.execution(id)[0]);
  remoteJobs.journal = opts.database;
  const managedPool = !hosted ? undefined : createManagedRuntime(dataDir, {
    runners: () => Object.values(store.state.runners),
    online: id => remoteJobs.available(id),
    busy: id => Object.values(store.state.executions).some(ex => (ex.placement?.runnerId ?? ex.dispatchOptions?.runnerId) === id &&
      !["Succeeded", "Failed", "Interrupted", "Cancelled"].includes(ex.state)) ||
      Object.values(store.state.leases).some(lease => lease.runnerId === id && lease.status === "active"),
  });
  const runtimes: Partial<Record<RuntimeKind, RuntimeAdapter>> = { remote: new PullRuntimeAdapter(remoteJobs, artifacts,
    // a runner's checks get only its own environment's and its own secrets whose reach is "runner-checks" (no shipped kind is)
    ({ runnerId, poolId }) => secrets.forRunner({ runnerId, environmentId: environmentFor(Object.values(store.state.settings?.environments ?? {}), "remote", poolId)?.id })) };
  if (!hosted) {
    runtimes.native = new NativeRuntimeAdapter(artifacts);
    runtimes.docker = docker;
    for (const kind of ["vmss-docker", "dedicated-vm", "kubernetes"] as const) runtimes[kind] = new RemoteRuntimeAdapter(kind);
  }

  // runner daemon registration (in-process for the local edition) + declared enterprise pools
  // Keep controller metadata for the startup and overview contracts, never add it to hosted capacity.
  const local: RunnerRegistration = hosted ? {
    runnerId: "hosted-controller", poolId: "local", status: "offline", platform: nativePlatform(),
    runtimes: [], installedComponents: [], cachedImages: [], hardwareCapabilities: [], securityProfiles: [], networkProfiles: [],
    capacity: { cpu: 0, memoryGB: 0, diskGB: 0 }, executionUnavailable: "Controller only",
  } : await discoverLocalRunner(registry);
  const dockerId = local.runnerId + "-docker";
  async function discoverDockerRunner(caps: typeof dockerCaps): Promise<RunnerRegistration | undefined> {
    if (!caps.available) return;
    const details = await run("docker", ["info", "--format", "{{.NCPU}} {{.MemTotal}}"], { timeoutMs: 5000 });
    if (details.code) return;
    const [cpu, bytes] = details.stdout.trim().split(" ").map(Number);
    return { ...local, runnerId: dockerId, platform: caps.platform, runtimes: ["docker"], installedComponents: [], hardwareCapabilities: [], integrationProbes: undefined,
      capacity: { cpu, memoryGB: Math.floor(bytes / 1024 ** 3), diskGB: local.capacity.diskGB },
      networkProfiles: ["restricted", "approved-registry", "approved-model-endpoints"] };
  }
  const localDocker = await discoverDockerRunner(dockerCaps);
  const localIds = new Set(hosted ? [] : [local.runnerId, dockerId]);
  let refreshing: Promise<void> | undefined;
  function refreshDocker() {
    if (hosted) return Promise.resolve();
    return refreshing ??= (async () => {
      const caps = await docker.discover();
      Object.assign(dockerCaps, caps);
      const previous = store.state.runners[dockerId];
      if (!caps.available) {
        if (previous && previous.status !== "offline") store.mutate(() => { previous.status = "offline"; });
      } else if (!previous || previous.status === "offline" || previous.platform.architecture !== caps.platform.architecture) {
        const next = await discoverDockerRunner(caps);
        if (next) store.mutate(s => { s.runners[dockerId] = next; });
      }
    })().finally(() => { refreshing = undefined; });
  }
  store.mutate((s) => {
    for (const id of Object.keys(s.runners)) if (s.runners[id].declaredOnly || s.runners[id].poolId === "local") delete s.runners[id];
    if (hosted) {
      for (const runner of Object.values(s.runners)) runner.status = "offline";
      return;
    }
    s.runners[local.runnerId] = local;
    if (localDocker) s.runners[localDocker.runnerId] = localDocker;
    for (const r of declaredRunners()) s.runners[r.runnerId] = r;
  });
  if (!hosted) ledger.emitEvent({ eventType: "runner.registered", initiativeId: "-", runnerId: local.runnerId, payload: { platform: local.platform, runtimes: local.runtimes, components: local.installedComponents.length } });
  const runnerInventory = (): RunnerRegistration[] => {
    // explicit reservations from active leases (§21), not OS utilization
    const active = Object.values(store.state.leases).filter((l) => l.status === "active");
    const workers = Object.values(store.state.runners).filter(r => !opts.tenant || r.poolId === opts.tenant.id);
    // The hosted pilot qualifies only enrolled Linux Docker workers. Never honor an extra runtime from an old registration.
    const eligible = hosted ? workers.filter(r => r.jobTransport === "pull-v1" && r.platform.os === "linux" && r.runtimes.includes("docker"))
      .map(r => ({ ...r, runtimes: ["docker" as const] })) : workers;
    return eligible.map((r) => {
      const mine = active.filter(l => l.runnerId === r.runnerId).flatMap(l => {
        const compiled = store.state.environments[store.state.executions[l.executionId]?.environmentId ?? ""]?.compiled;
        const plan = compiled?.physicalPlan;
        if (!plan) return [];
        const sidecars = plan.runtime === "docker" ? plan.serviceSpecs?.length ?? 0 : 0;
        const proxy = plan.runtime === "docker" && !!plan.modelHosts?.length;
        return [{
          iosSimulators: compiled.graph.nodes.some(n => n.componentId === "build.xcode") ? 1 : 0,
          cpu: plan.resources.cpu + sidecars * SERVICE_RESERVATION.cpu + (proxy ? 0.25 : 0),
          memoryGB: plan.resources.memoryGB + sidecars * SERVICE_RESERVATION.memoryGB + (proxy ? 96 / 1024 : 0),
        }];
      });
      // daemon-backed runners that stop heartbeating are treated as offline (never scheduled)
      const stale = !r.declaredOnly && r.poolId !== "local" && r.lastHeartbeat && Date.now() - Date.parse(r.lastHeartbeat) > 45_000;
      return { ...r, status: stale ? "offline" as const : r.status,
        executionUnavailable: managedPool ? managedPool.unavailable(r) : !r.declaredOnly && !localIds.has(r.runnerId) && (r.jobTransport !== "pull-v1" || !remoteJobs.available(r.runnerId)) ? "runner job channel is offline or disabled" : undefined,
        reserved: { ...(r.capacity.iosSimulators !== undefined && { iosSimulators: mine.reduce((a, b) => a + b.iosSimulators, 0) }), cpu: mine.reduce((a, b) => a + b.cpu, 0), memoryGB: mine.reduce((a, b) => a + b.memoryGB, 0) } };
    });
  };

  const factory = new EnvironmentFactory(registry, policy, runnerInventory, new ImageIndex(dataDir));
  const leases = new LeaseManager(store);
  const workspaces = new WorkspaceManager(dataDir);
  const supervisor = new HeuristicSupervisor(registry);
  // wave3-B3: each task's plannerRoute picks the installed harness (opts.planProposer in tests) or a model connection's API
  const credentials = createRunnerCredentials({ store, ledger, models, scope, secrets, localId: local.runnerId, inventory: runnerInventory, jobs: remoteJobs });
  const planningHarness: PlanProposer = hosted
    ? { async propose() { throw new Error("Hosted planning requires a model API connection or single-step planning."); } }
    : opts.planProposer ?? new HarnessPlanProposer(credentials.localChoice);
  const plannerRoutes = createPlannerRouteService({ store, ledger, secrets, scope, harness: planningHarness, fetcher: opts.modelFetcher });
  const decomposer = new ModelSupervisor(supervisor, plannerRoutes.proposer, { prompts, artifacts, redact: plannerRoutes.redact });
  const verifyTree = createTreeVerifier(runtimes, id => localIds.has(id), registry);
  const engine = new WorkflowEngine({ hosted, managedPool, workspaceOfTask: scope.workspaceOfTask, verifyTree, store, ledger, artifacts, factory, leases, workspaces, harnesses, runtimes, supervisor, runnerInventory, localRunnerId: () => local.runnerId, isLocalRunner: id => localIds.has(id), prompts,
    admitExecution: opts.tenant ? tenantAdmission(opts.tenant.maxExecutions, store.state)
      : opts.workspaceLimitsFile ? workspaceAdmission(opts.workspaceLimitsFile, store.state, scope.workspaceOfTask) : undefined,
    prepareCredential: credentials.prepare,
    scopedTiers: id => scope.tierTableFor(id),
    harnessIntegrations: (id, harness) => scope.harnessSettingsFor({ initiativeId: id }, harness), // wave2-B3
    approvalTimeoutMinutes: id => scope.approvalTimeoutFor(id), // wave3-B4
    modelRoute: { check: pinned => models.route(pinned), broker: pinned => models.broker(pinned), // model-broker
      preflight: models.preflight } }); // wave2-B2
  const personal = new PersonalGitHub();
  const githubSelection = () => {
    const account = store.state.settings?.personalGitHubAccount;
    if (account && !opts.desktopGitHub) throw new Error("This profile selected personal GitHub publishing. Open it on loopback to use or change that selection.");
    return account;
  };
  const githubSettings = () => ({ enabled: !!opts.desktopGitHub, account: store.state.settings?.personalGitHubAccount ?? null });
  async function selectGitHub(account: unknown) {
    if (!opts.desktopGitHub) throw new Error("Personal GitHub selection is only available on a local controller.");
    if (account !== null && typeof account !== "string") throw new Error("Choose a GitHub login or the configured token.");
    const selected = account === null ? undefined : await personal.confirm(account);
    store.mutate(s => { if (selected) s.settings.personalGitHubAccount = selected; else delete s.settings.personalGitHubAccount; });
    return githubSettings();
  }
  // wave1-B5: GitHub App connections and bindings. A bound repository delivers through the App with short-lived installation
  // credentials. Any other GitHub repository uses the selected personal GitHub CLI account on a desktop controller, else
  // "Legacy token delivery" with DEVSTUDIO_GITHUB_TOKEN; neither reaches a repository the App manages.
  const github = createGitHubService({ tenant: opts.tenant?.github, store, ledger, secrets, dataDir, registerRepository: (path, name, projectId) => registerRepository(path, name, { projectId }),
    projectWorkspace: id => store.state.projects[id]?.studioWorkspaceId, workspaceExists: id => !!store.state.studioWorkspaces[id],
    fetcher: opts.github?.fetcher, git: opts.github?.git, now: opts.github?.now });
  const tokenPublisher = new GitHubPublisher(() => process.env.DEVSTUDIO_GITHUB_TOKEN, opts.github?.fetcher, opts.github?.git);
  const appPublisher = new GitHubAppPublisher(github, store, ledger, dataDir);
  const pullRequests = hosted ? appPublisher : new RoutingPublisher(appPublisher,
    new DesktopGitHubPublisher(githubSelection, personal, tokenPublisher), github, () => store.state.repositories);
  // wave2-B1: CI and review visibility for delivered drafts: the signed webhook inbox and polling through the App
  const githubCi = createGitHubCi({ store, ledger, secrets, svc: github, fetcher: opts.github?.fetcher, now: opts.github?.now,
    legacyToken: () => hosted ? undefined : process.env.DEVSTUDIO_GITHUB_TOKEN, legacyPolling: !hosted && (opts.github?.legacyPolling ?? process.env.DEVSTUDIO_GITHUB_TOKEN_CI_POLLING === "1") });
  void githubCi.drain(); // deliveries stored before a restart and not yet processed
  githubCi.start(opts.github?.ciPollMs ?? 0);
  // wave3-B1: governed merge and queue. Anything sent before a restart whose outcome was not settled is read back from GitHub.
  const githubMerge = createGitHubMerge({ store, ledger, svc: github });
  const mergesReconciled = githubMerge.reconcileAll().catch(() => 0);
  githubMerge.start(opts.github?.ciPollMs ?? 0);
  const integration = new IntegrationEngine(store, ledger, artifacts, verifyTree, pullRequests, undefined,
    // resolution order: the environment's secret, then the runner's, then the server variable the plan names (as before)
    (target, scope) => secrets.resolve("registry-token", scope, { variable: tokenVariable(target) }));
  const environments = createEnvironmentService({ store, ledger, secrets, runnerInventory, isLocalRunner: id => localIds.has(id) });
  const reconciled = opts.reconcile === false ? [] : await engine.reconcile();
  // a delivery to several repositories that was mid-way when the controller stopped is finished (or its undo is) in the background
  const groupsResumed: Promise<string[]> = opts.reconcile === false ? Promise.resolve([]) : integration.resumeGroups().catch(() => []);

  async function harnessAvailability(force = false): Promise<Record<HarnessId, HarnessCapabilities>> {
    const out = {} as Record<HarnessId, HarnessCapabilities & { auth: { ok: boolean; detail: string } }>;
    // The Docker image and login are probed by the worker on each attempt. Controller logins cannot qualify them.
    if (hosted) return out;
    const ids = Object.keys(harnesses) as HarnessId[];
    if (force || !local.integrationProbes) {
      const results = await Promise.all(ids.map(id => probeHarnessIntegrations(harnesses, id)));
      store.mutate(() => { local.integrationProbes = Object.assign({}, ...results); });
    }
    const probes = local.integrationProbes!;
    await Promise.all(ids.map(async id => {
      const base = harnesses[id];
      const caps = await base.discover(force);
      try {
        // wave2-B3: the installation's harnessIntegrations choice over the YAML seed
        const { available, integration } = integrationChoice(id, scope.harnessSettingsFor("installation", id)?.settings ?? registry.get("harness." + id)?.spec.harnessSettings, probes);
        const active = available && caps.integration.active !== integration.id ? resolveHarnessAdapter(harnesses, id, integration.id) : base;
        const selected = active === base ? caps : await active.discover(force);
        out[id] = available ? { ...selected, auth: credentials.status(id) ?? active.authStatus() } : {
          ...caps, available: false, integration: { ...caps.integration, active: null },
          unsupportedReason: integration.reason, auth: base.authStatus(),
        };
      } catch (error) {
        out[id] = { ...caps, available: false, integration: { ...caps.integration, active: null },
          unsupportedReason: error instanceof Error ? error.message : String(error), auth: base.authStatus() };
      }
    }));
    return out;
  }

  // ───────── repository service ─────────
  async function registerRepository(path: string, name?: string, { projectId, ...flags }: { readOnly?: boolean; restricted?: boolean; projectId?: string } = {}): Promise<Repository> {
    if (projectId !== undefined) scope.project(projectId); // a repository added from a project joins it
    if (!existsSync(path)) throw new Error(`path not found: ${resolve(path)}`);
    const abs = realpathSync(path);
    if (!statSync(abs).isDirectory()) throw new Error("attach a repository or directory");
    const existing = Object.values(store.state.repositories).find((r) => r.path === abs);
    if (existing) { if (projectId) scope.adoptRepository(existing.id, projectId); return existing; }
    const top = await git(abs, "rev-parse", "--show-toplevel");
    const isGit = top.code === 0 && realpathSync(top.stdout.trim()) === abs;
    const repo: Repository = { id: newId("REPO"), name: name ?? basename(abs), path: abs, kind: isGit ? "git" : "directory", registeredAt: nowIso(), ...flags };
    store.mutate((s) => { s.repositories[repo.id] = repo; });
    scope.adoptRepository(repo.id, projectId);
    ledger.emitEvent({ eventType: "repository.registered", initiativeId: "-", payload: { repositoryId: repo.id, path: abs, kind: repo.kind } });
    return repo;
  }
  async function inspectRepository(id: string) {
    const repo = store.state.repositories[id]; if (!repo) throw new Error("unknown repository");
    const profile = await scanRepository(id, repo.path);
    if (repo.readOnly) profile.strategy = { ...profile.strategy, scenarios: [...profile.strategy.scenarios, "read-only"], checkout: "read-only", delivery: "proposal-only" };
    store.mutate((s) => { s.profiles[id] = profile; });
    ledger.emitEvent({ eventType: "repository.dependencies.discovered", initiativeId: "-", payload: { repositoryId: id, facts: profile.facts.length, conflicts: profile.conflicts.length, summary: profile.summary }, artifactRefs: [artifacts.putJson(profile).uri] });
    return profile;
  }
  async function snapshotRepository(id: string, includeUncommitted = false, requestedBranch?: unknown) {
    const repo = store.state.repositories[id];
    const profile = store.state.profiles[id] ?? (await inspectRepository(id));
    const snap = await createSnapshot(id, repo.path, profile.strategy, includeUncommitted, dataDir, branchName(requestedBranch));
    if (snap.sourcePath) {
      const scanned = await scanRepository(id, snap.sourcePath);
      snap.profile = { ...scanned, strategy: snap.strategy };
    }
    store.mutate(s => { s.snapshots[snap.id] = snap; });
    const { profile: _profile, ...metadata } = snap;
    ledger.emitEvent({ eventType: "repository.snapshot.created", initiativeId: "-", payload: metadata });
    return snap;
  }

  async function analyzeRepository(id: string, requested: unknown = {}, snapshot?: RepositorySnapshot, by = "studio-user", branch?: unknown) {
    const repo = store.state.repositories[id];
    if (!repo) throw new Error("unknown repository");
    if (hosted) throw new Error("Repository knowledge analysis requires a local analysis worker.");
    const options = validateRkpOptions(requested) ?? {};
    if (repo.restricted && usesRkpModels(options)) throw new Error("restricted repositories support rules-only RKP analysis");
    const pinned = snapshot ?? await snapshotRepository(id, false, branch);
    if (pinned.repositoryId !== id || !pinned.sourcePath || !await checkedGit(pinned.sourcePath, "ls-tree", "--name-only", pinned.commitSha)) {
      throw new Error("RKP analysis requires existing brownfield source");
    }
    const report = await rkpCompiler.compile(pinned, options);
    store.mutate(s => { s.repositoryKnowledge[report.id] = report; });
    ledger.emitEvent({ eventType: "repository.knowledge.compiled", initiativeId: "-", actor: { type: "human", identity: by },
      payload: { id: report.id, repositoryId: id, commitSha: report.commitSha, status: report.status, options },
      artifactRefs: [report.summaryRef, report.manifestRef, ...(report.scannersRef ? [report.scannersRef] : [])] });
    return report;
  }

  // ───────── planning ─────────
  async function createInitiative(title: string, objective: string, repositoryIds: string[], workflow?: Workflow, checks?: WorkflowChecks,
      rkpOptions?: RkpOptions | null, requestedSources?: unknown, requestedTarget?: unknown, decompose?: boolean, requestedProject?: unknown, creator?: Identity) {
    if (!title?.trim() || !objective?.trim() || !repositoryIds?.length || repositoryIds.some(id => !store.state.repositories[id])) throw new Error("title, objective and registered repository IDs required");
    if (workflow && !WORKFLOWS.includes(workflow)) throw new Error("unknown workflow");
    if (decompose !== undefined && typeof decompose !== "boolean") throw new Error("decompose must be true or false");
    validateChecks(checks);
    // `null` is an explicit "do not study the code", which a project default cannot turn back on
    const rkp = rkpOptions === null ? null : validateRkpOptions(rkpOptions);
    const { sources, target } = taskSelections(requestedSources, requestedTarget, repositoryIds);
    if (rkp && (workflow === "bootstrap" || workflow === "demo")) throw new Error("RKP analysis requires a brownfield workflow");
    if (workflow === "demo" && (Object.keys(sources ?? {}).length || target)) throw new Error("the conformance demo uses its fixture source and destination");
    if (target?.repositoryId && !store.state.repositories[target.repositoryId]) throw new Error("target repository is not registered");
    const requested = new Set(repositoryIds);
    if ([...Object.keys(checks?.byRepository ?? {}), ...checks?.migrationOrder ?? []].some(id => !requested.has(id))) {
      throw new Error("verification inputs must reference repositories in this initiative");
    }
    const projectId = scope.projectForTask(repositoryIds, requestedProject, id => canSee(creator, scope.scopesOf.project(id)));
    if (hosted) {
      if (target || workflow === "demo" || rkp) throw new Error("Hosted tasks require GitHub App sources, the default destination and no local analysis.");
      for (const id of requested) github.requireBinding(id, scope.project(projectId).studioWorkspaceId);
    }
    const choices = { projectId, repositoryIds: [...new Set(repositoryIds)] };
    scope.assertTaskChoice(choices, "decompose", decompose);
    scope.assertTaskChoice(choices, "rkp", rkp);
    // an explicit choice (either way) is kept so it wins over the project's default; left out, the task inherits it
    const ini: Initiative = { id: newId("INIT"), title, objective, workflow, checks, ...rkp !== undefined && { rkp }, sources, target, ...decompose !== undefined ? { decompose } : {},
      repositoryIds: [...new Set(repositoryIds)], createdAt: nowIso(), status: "draft" as const, projectId };
    store.mutate((s) => { s.initiatives[ini.id] = ini; });
    return ini;
  }
  /** Each repository of a task with its profile and a fresh snapshot of the selected branch: what the planner reads. */
  async function planningRepositories(ini: Initiative) {
    const repos = [];
    for (const rid of ini.repositoryIds) {
      const repo = store.state.repositories[rid];
      const profile = store.state.profiles[rid] ?? (await inspectRepository(rid));
      const selected = ini.sources?.[rid];
      // wave1-B5: a bound repository is fetched from GitHub through the App first, so the plan pins the commit GitHub has
      if (github.bindingFor(rid)) await github.fetchSource(rid, selected?.branch, scope.workspaceOfTask(ini));
      const snapshot = await snapshotRepository(rid, false, selected?.branch);
      if (selected?.folder && (await checkedGit(snapshot.sourcePath!, "cat-file", "-t", snapshot.commitSha + ":" + selected.folder)) !== "tree") {
        throw new Error(`${repo.name}: source folder is not a directory in the selected snapshot`);
      }
      repos.push({ repo, profile: snapshot.profile ?? profile, snapshot });
    }
    return repos;
  }

  /**
   * Makes a plan, or a new plan revision. `planningVariant` picks a named variant of the planning prompt instead of the
   * active revision (docs/prompt-plan.md §4.5); the plan records it, so plans made with different variants can be compared.
   */
  async function planInitiative(initiativeId: string, by?: string, opts: { planningVariant?: string } = {}) {
    const stored = store.state.initiatives[initiativeId]; if (!stored) throw new Error("unknown initiative");
    const ini = scopedInitiative(stored);
    models.planProfile(initiativeId); // wave2-B2: a profile that no longer resolves is refused before any planning work
    const explicit = typeof opts.planningVariant === "string" && opts.planningVariant.trim() ? opts.planningVariant.trim() : undefined;
    if (explicit && !ini.decompose) throw new Error("a planning prompt variant only applies when the request is broken into steps");
    if (explicit) scope.assertTaskChoice({ initiativeId }, "planningVariant", explicit);
    // no explicit variant: the repository's, project's or workspace's default, if one is set (else the active revision)
    const inherited = !explicit && ini.decompose ? scope.value({ initiativeId }, "planningVariant").value ?? undefined : undefined;
    const variant = explicit ?? inherited;
    const planning = variant ? { prompt: prompts.pick("planning.decompose", variant), variant } : undefined;
    if (hosted && ini.rkp) throw new Error("Disable local repository analysis before hosted planning.");
    const repos = await planningRepositories(ini);
    const proposed = await (ini.decompose ? decomposer : supervisor).plan({ initiative: ini, repos, availability: await harnessAvailability(), planning });
    for (const work of proposed.packages) {
      const source = work.spec.repositories[0];
      const selected = ini.sources?.[source.id];
      if (selected) Object.assign(source, selected);
      if (selected?.folder && work.spec.output !== "report") {
        work.spec.scope.writable = [selected.folder + "/**"];
      }
      if (!ini.target || work.spec.output === "report") continue;
      const destination = store.state.repositories[ini.target.repositoryId ?? source.id];
      if (destination.readOnly) throw new Error(`${destination.name}: delivery destination is read-only`);
      const branch = ini.target.branch;
      if (branch && destination.kind !== "git") throw new Error("a plain local folder cannot receive a Git branch");
      const head = branch ? await git(destination.path, "rev-parse", "--verify", "refs/heads/" + branch + "^{commit}") : undefined;
      const expectedHead = head?.code === 0 ? head.stdout.trim() : undefined;
      const fallback = destination.kind === "git" && destination.id !== source.id
        ? await git(destination.path, "rev-parse", "--verify", "HEAD^{commit}") : undefined;
      const baseHead = expectedHead ?? (fallback?.code === 0 ? fallback.stdout.trim() : undefined);
      work.spec.target = { repositoryId: destination.id, branch, expectedHead, baseHead };
    }
    if (ini.rkp) {
      const reports = new Map<string, RepositoryKnowledge>();
      for (const { repo, snapshot } of repos) reports.set(snapshot.id, await analyzeRepository(repo.id, ini.rkp, snapshot, by));
      for (const work of proposed.packages) {
        const knowledge = reports.get(work.spec.repositories[0]?.snapshotId ?? "");
        if (knowledge) {
          const { id, repositoryId, commitSha, rkpHash, summaryRef } = knowledge;
          work.spec.repositoryKnowledge = { id, repositoryId, commitSha, rkpHash, summaryRef };
        }
      }
    }
    // wave2-B4: each change step locks its repository's, else its project's, skill profile after the skills planning chose
    applySkillProfiles(proposed.packages, repositoryId => scope.value({ projectId: scope.projectIdOf(ini), repositoryId }, "skillProfile"), id => registry.skill(id));
    return publishPlan(stored, proposed); // the stored task (the plan id and status land on it), not the copy with inherited settings
  }

  /**
   * A planning trial (docs/prompt-plan.md §4.3): runs the planner on a task's current snapshot with a draft, a saved
   * revision or a variant of the planning prompt, and returns what came back. No plan is made and nothing about the task
   * changes. `harness` limits the planner to that agent; otherwise it picks as it does for a real plan.
   */
  async function trialPlanning(initiativeId: string, prompt: ResolvedPrompt, harness?: string) {
    const stored = store.state.initiatives[initiativeId]; if (!stored) throw new Error("unknown initiative");
    const ini = scopedInitiative(stored);
    const repos = await planningRepositories(ini);
    const availability = await harnessAvailability();
    if (harness) {
      if (!(harness in availability)) throw new Error(`unknown agent ${harness}`);
      for (const id of Object.keys(availability) as HarnessId[]) if (id !== harness) delete availability[id];
    }
    return decomposer.trial({ initiative: ini, repos, availability }, prompt);
  }

  /** What the planning prompt renders from for a task, at a fresh snapshot: the Studio's "From a real task" preview. */
  async function planningInputFor(initiativeId: string) {
    const ini = store.state.initiatives[initiativeId]; if (!ini) throw new Error("unknown initiative");
    return (await decomposer.planningInput({ initiative: ini, repos: await planningRepositories(ini), availability: {} as Record<HarnessId, HarnessCapabilities> })).planningInput;
  }

  /**
   * The task-brief revision a dispatch uses when a named variant is chosen (docs/prompt-plan.md §4.5). With no explicit
   * choice, the variant the plan's task inherits from its repository, project or workspace, if any.
   */
  function briefChoice(variant: unknown, planId?: unknown) {
    const initiativeId = typeof planId === "string" ? store.state.plans[planId]?.initiativeId : undefined;
    if (typeof variant !== "string" || !variant.trim()) {
      const inherited = initiativeId ? scope.value({ initiativeId }, "briefVariant").value : undefined;
      return inherited ? { revision: prompts.pick("dispatch.task-brief", inherited).revision, variant: inherited } : undefined;
    }
    if (initiativeId) scope.assertTaskChoice({ initiativeId }, "briefVariant", variant.trim());
    return { revision: prompts.pick("dispatch.task-brief", variant.trim()).revision, variant: variant.trim() };
  }

  /**
   * A task with the settings it inherits filled in (decomposition and repository study), for planning. Only what the task
   * left out is inherited; the stored task keeps exactly what the person chose.
   */
  function scopedInitiative(ini: Initiative): Initiative {
    const decompose = scope.value({ initiativeId: ini.id }, "decompose").value === true;
    const rkp = ini.workflow === "bootstrap" || ini.workflow === "demo" ? undefined : scope.value({ initiativeId: ini.id }, "rkp").value ?? undefined;
    const { decompose: _d, rkp: _r, ...rest } = ini;
    return { ...rest, ...decompose && { decompose }, ...rkp && { rkp } };
  }

  function publishPlan(ini: Initiative, proposed: Parameters<typeof finalizePlan>[0], by?: string) {
    const prev = Object.values(store.state.plans).filter(p => p.initiativeId === ini.id);
    const plan = finalizePlan(proposed, prev.length + 1);
    // wave2-B2: a task with an effective execution profile pins it on the plan, and its steps run on the profile's harness.
    // Without one, the plan carries no profile field and routes (and digests) exactly as before profiles.
    const pinned = models.planProfile(ini.id);
    if (pinned) {
      plan.executionProfile = pinned;
      for (const work of plan.packages) work.spec.execution.preferredHarness = pinned.harness;
    }
    store.mutate((s) => {
      s.plans[plan.id] = plan; ini.planId = plan.id; ini.status = "planned";
      for (const w of plan.packages) s.packageStates[packageKey(plan.id, w.metadata.id)] = { state: "Planned", planId: plan.id, history: [{ at: nowIso(), to: "Planned" }] };
    });
    ledger.emitEvent({ eventType: prev.length ? "plan.revised" : "plan.created", initiativeId: ini.id,
      ...(by ? { actor: { type: "human", identity: by } as const } : {}),
      payload: { planId: plan.id, revision: plan.revision, packages: plan.packages.length, conflicts: plan.conflicts.length, planner: plan.planner } });
    return plan;
  }

  function revisePlanWithEvidence(initiativeId: string, requested: unknown, by?: string) {
    const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();
    const revision = requested as Partial<PlanEvidenceRevision> | null;
    if (!revision || !nonempty(revision.basePlanId) || !nonempty(revision.knowledgeId) ||
        !nonempty(revision.summary) || !Array.isArray(revision.steps) || !revision.steps.length) {
      throw new Error("base plan, RKP run, summary and evidence-backed steps required");
    }
    const ini = store.state.initiatives[initiativeId];
    const base = store.state.plans[revision.basePlanId];
    if (!ini || !base || ini.planId !== base.id || base.initiativeId !== ini.id) throw new Error("base plan is no longer the current revision");
    if (base.approved || Object.values(store.state.executions).some(run => run.planId === base.id)) {
      throw new Error("evidence revisions require an unapproved draft with no executions");
    }
    const report = store.state.repositoryKnowledge[revision.knowledgeId];
    if (!report?.scannersRef || !base.packages.some(work => work.spec.repositories[0]?.id === report.repositoryId &&
        work.spec.repositories[0].baseline === report.commitSha)) throw new Error("RKP scanner run must match the draft repository and baseline");
    const index = artifacts.getJson<RkpScannerRunIndex[]>(report.scannersRef);
    if (!index) throw new Error("scanner evidence index not found");

    const byScanner = new Map<string, RkpScannerFinding[]>();
    const steps = revision.steps.map(step => {
      if (!step || !nonempty(step.title) || !nonempty(step.action) || !nonempty(step.acceptance) ||
          !Array.isArray(step.evidence) || !step.evidence.length) throw new Error("each step requires an action, acceptance and scanner evidence");
      const evidence = step.evidence.map((source: PlanEvidenceSource) => {
        if (!source || !nonempty(source.scannerId) || !nonempty(source.evidenceId) || !nonempty(source.path) ||
            !nonempty(source.label) || !Number.isSafeInteger(source.line) || source.line < 1) {
          throw new Error("invalid scanner evidence citation");
        }
        if (!byScanner.has(source.scannerId)) {
          const entry = index.find(item => item.scanner.id === source.scannerId);
          byScanner.set(source.scannerId, entry ? artifacts.getJson<RkpScannerFinding[]>(entry.evidenceRef) ?? [] : []);
        }
        if (!byScanner.get(source.scannerId)?.some(row => row.evidenceId === source.evidenceId &&
            row.path === source.path && row.line === source.line)) throw new Error("scanner evidence citation not found in the pinned run");
        const { scannerId, evidenceId, path, line, label } = source;
        return { scannerId, evidenceId, path, line, label };
      });
      return { title: step.title, action: step.action, acceptance: step.acceptance, evidence };
    });
    const { id, repositoryId, commitSha, rkpHash, summaryRef } = report;
    const knowledge = { id, repositoryId, commitSha, rkpHash, summaryRef };
    const { summary } = revision;
    const packages = structuredClone(base.packages);
    let expectedInventory: string | undefined;
    if (revision.rehearsalInventory !== undefined) {
      if (!packages.some(work => work.spec.repositories[0]?.id === repositoryId && work.spec.repositories[0].baseline === commitSha &&
          work.spec.workflow === "migration" && work.spec.acceptance.includes("rehearsal@1"))) {
        throw new Error("expected inventory requires a migration rehearsal for the pinned repository");
      }
      expectedInventory = artifacts.putJson(validateRehearsalInventory(revision.rehearsalInventory)).uri;
    }
    for (const work of packages) {
      if (work.spec.repositories[0]?.id !== repositoryId || work.spec.repositories[0].baseline !== commitSha) continue;
      work.spec.repositoryKnowledge = knowledge;
      work.spec.objective = [summary, ...steps.map(step => `${step.title}. ${step.action} Acceptance. ${step.acceptance}`)].join("\n\n");
      if (expectedInventory && work.spec.workflow === "migration" && work.spec.acceptance.includes("rehearsal@1")) {
        work.spec.checks = { ...work.spec.checks, expectedInventory };
      }
    }
    return publishPlan(ini, { initiativeId, planner: base.planner, packages,
      solutionDesign: { ...base.solutionDesign, summary, scannerEvidence: { knowledge, steps } } }, by);
  }
  function approvePlan(planId: string, by = "studio-user", requested?: { runnerId?: string; runtime?: RuntimeKind; platform?: RunnerRegistration["platform"]; harness?: HarnessId; network?: string }) {
    const plan = store.state.plans[planId]; if (!plan) throw new Error("unknown plan");
    let target = plan.executionTarget;
    if (requested?.runnerId || requested?.runtime || ((opts.desktopTargets || hosted) && !plan.approved)) {
      const inventory = runnerInventory().filter(r => r.status === "ready" && !r.declaredOnly && !r.executionUnavailable);
      const candidates = inventory.filter(r => requested?.runnerId ? r.runnerId === requested.runnerId : hosted || localIds.has(r.runnerId));
      const reasons = new Set<string>();
      target = undefined;
      for (const runner of candidates) {
        if (requested?.platform && (requested.platform.os !== runner.platform.os || requested.platform.architecture !== runner.platform.architecture)) {
          throw new Error("Selected worker platform changed before approval");
        }
        for (const runtime of runner.runtimes.filter(k => !requested?.runtime || requested.runtime === k)) {
          if ((opts.desktopTargets || hosted) && !plan.approved) {
            const compatible = plan.packages.every(workPackage => {
              const source = workPackage.spec.repositories[0];
              const harness = requested?.harness ?? workPackage.spec.execution.preferredHarness;
              const network = requested?.network ?? workPackage.spec.execution.network ?? (harness === "fixture" ? "approved-registry" : undefined);
              const result = factory.compile({ repositoryId: source.id, commit: source.baseline, profile: store.state.profiles[source.id],
                workPackage, harness, network, platform: runner.platform, runnerId: runner.runnerId, requiredRuntime: runtime, requireLive: true });
              for (const reason of result.blockedReasons) reasons.add(reason);
              return result.status === "compiled";
            });
            if (!compatible) continue;
          }
          target = { runnerId: runner.runnerId, runtime, platform: { ...runner.platform } };
          break;
        }
        if (target) break;
      }
      if (!target) throw new Error(["No eligible execution target", ...reasons].join(". "));
    }
    const digest = approvedPlanDigest({ ...plan, executionTarget: target });
    if (plan.approvedDigest === digest && plan.approved) return plan;
    if (plan.approvedDigest && plan.approvedDigest !== digest) throw new Error("plan changed after approval; create a new revision");
    const missingBundles = keepLockedBundles(plan.packages, artifacts); // wave1-B3: approved bundles stay stageable by digest
    if (missingBundles.length) throw new Error(`cannot approve: ${missingBundles.join("; ")}. Plan again to lock the current bundles.`);
    store.mutate(s => { if (target) plan.executionTarget = target; plan.approved = true; plan.approvedBy = by; plan.approvedDigest = digest;
      if (s.initiatives[plan.initiativeId].planId === planId) s.initiatives[plan.initiativeId].status = "approved"; });
    ledger.emitEvent({ eventType: "plan.approved", initiativeId: plan.initiativeId, actor: { type: "human", identity: by }, payload: { planId, revision: plan.revision, digest, ...(target && { executionTarget: target }) } });
    return plan;
  }

  /**
   * Change a step's complexity, and so its model tier, before the plan is approved. The tier is part of the package, so the
   * approved digest covers it; after approval it is fixed, like every other part of the plan.
   */
  function setComplexity(planId: string, packageId: string, level: unknown, reason?: unknown, by = "studio-user") {
    const plan = store.state.plans[planId]; if (!plan) throw new Error("unknown plan");
    const wp = plan.packages.find(w => w.metadata.id === packageId); if (!wp) throw new Error("unknown step");
    if (plan.approved || plan.approvedDigest) throw new Error("The model tier is chosen before the plan is approved. Make a new plan to change it.");
    if (!isComplexity(level)) throw new Error("Choose low, medium or high");
    const why = typeof reason === "string" ? reason.replace(/\s+/g, " ").trim().slice(0, 200) : "";
    const before = wp.spec.complexity;
    store.mutate(() => { wp.spec.complexity = { level, reason: why || (before?.level === level ? before.reason : `Changed from ${before?.level ?? "medium"} to ${level} by ${by}.`), source: "person" }; });
    ledger.emitEvent({ eventType: "plan.package.complexity", initiativeId: plan.initiativeId, workPackageId: packageId, actor: { type: "human", identity: by },
      payload: { planId, from: before?.level ?? null, to: level } });
    return wp.spec.complexity;
  }

  /** The model tier table: the defaults, what Settings changed, the merged result, and what each harness accepts. */
  function modelTiers() {
    const stored = store.state.settings?.modelTiers ?? {};
    return { defaults: DEFAULT_MODEL_TIERS, stored, effective: effectiveTierTable(stored), support: TIER_SUPPORT };
  }
  function setModelTiers(raw: unknown, by = "studio-user") {
    const table = raw === null ? {} : validateTierTable(raw);
    store.mutate(s => { s.settings = { ...s.settings, modelTiers: table }; });
    scope.touchInstallation(by);
    ledger.emitEvent({ eventType: "settings.model_tiers.updated", initiativeId: "-", actor: { type: "human", identity: by }, payload: { harnesses: Object.keys(table) } });
    return modelTiers();
  }
  /** What each step's agent would run with on its planned harness, for the plan view. */
  function plannedTiers(planId: string) {
    const plan = store.state.plans[planId]; if (!plan) throw new Error("unknown plan");
    const scoped = scope.tierTableFor(plan.initiativeId);
    const table = effectiveTierTable(withProfileTiers(scoped?.table ?? store.state.settings?.modelTiers, scoped?.locked ? undefined : plan.executionProfile?.modelTiers)); // wave2-B2
    return Object.fromEntries(plan.packages.map(w => [w.metadata.id, { harness: w.spec.execution.preferredHarness,
      ...resolveTier(table, w.spec.execution.preferredHarness, w.spec.complexity?.level ?? "medium", { model: w.spec.execution.model, effort: w.spec.execution.effort }) }]));
  }

  /** The package a repository declares at the commit a step starts from, if any. */
  async function packageAtBaseline(repositoryId: string, commit: string) {
    const repo = store.state.repositories[repositoryId];
    const shown = repo ? await git(repo.path, "show", `${commit}:package.json`) : undefined;
    if (!shown || shown.code) return undefined;
    try { const m = JSON.parse(shown.stdout) as { name?: string; version?: string; private?: boolean }; return { name: m.name, version: m.version, private: Boolean(m.private) }; }
    catch { return undefined; }
  }

  /**
   * Choose, before the plan is approved, whether a step's repository is published as a package when it is delivered.
   * Returns what would be published and whether the credential is available on this server (never its value).
   */
  async function setPublishing(planId: string, packageId: string, publish: { registry: string; tokenEnv?: string; tag?: string; repositories?: string[] } | null, by = "studio-user") {
    const plan = store.state.plans[planId]; if (!plan) throw new Error("unknown plan");
    const wp = plan.packages.find(w => w.metadata.id === packageId); if (!wp) throw new Error("unknown step");
    if (plan.approved) throw new Error("Publishing is chosen before the plan is approved. Make a new plan to change it.");
    const spans = wp.spec.repositories.length > 1;
    let chosen: string[] | undefined;
    if (publish) {
      validateTarget(publish);
      chosen = spans ? [...new Set(publish.repositories ?? [])] : undefined;
      if (spans && !chosen!.length) throw new Error("Choose which of this step's repositories are published as packages");
      for (const source of wp.spec.repositories) {
        if (spans && !chosen!.includes(source.id)) continue;
        const name = store.state.repositories[source.id]?.name ?? source.id;
        const found = await packageAtBaseline(source.id, source.baseline);
        if (!found?.name) throw new Error(`${name} has no package.json with a name at its root, so there is no package to publish`);
        if (found.private) throw new Error(`${name}: package.json is marked private, so it cannot be published`);
      }
      if (spans && chosen!.some(id => !wp.spec.repositories.some(r => r.id === id))) throw new Error("That repository is not part of this step");
      if (wp.spec.scope.protected.some(glob => glob === "package.json" || glob === "**" || glob.endsWith("/package.json"))) throw new Error("package.json is off limits for this step, but the step has to raise the version");
    }
    store.mutate(() => {
      if (!publish) {
        delete wp.spec.publish;
        wp.spec.acceptance = wp.spec.acceptance.filter(a => a !== "version_raised");
        return;
      }
      wp.spec.publish = { registry: publish.registry.replace(/\/+$/, ""), ...(publish.tokenEnv && { tokenEnv: publish.tokenEnv }), ...(publish.tag && { tag: publish.tag }), ...(chosen && { repositories: chosen }) };
      // the step has to raise the version, so it may change package.json, and it is not done until it has
      const dirs = spans ? wp.spec.repositories.filter(r => chosen!.includes(r.id)).map(r => r.dir ? `${r.dir}/package.json` : "package.json") : ["package.json"];
      for (const path of dirs) if (!matchesAny(path, wp.spec.scope.writable)) wp.spec.scope.writable.push(path);
      if (!wp.spec.acceptance.includes("version_raised")) wp.spec.acceptance.push("version_raised");
    });
    ledger.emitEvent({ eventType: "plan.package.publishing", initiativeId: plan.initiativeId, workPackageId: packageId, actor: { type: "human", identity: by },
      payload: { planId, registry: publish?.registry ?? null } });
    return publishing(planId, packageId);
  }

  async function publishing(planId: string, packageId: string) {
    const plan = store.state.plans[planId]; if (!plan) throw new Error("unknown plan");
    const wp = plan.packages.find(w => w.metadata.id === packageId); if (!wp) throw new Error("unknown step");
    const spans = wp.spec.repositories.length > 1;
    const repositories = await Promise.all(wp.spec.repositories.map(async source => {
      const found = await packageAtBaseline(source.id, source.baseline);
      return { id: source.id, name: store.state.repositories[source.id]?.name ?? source.id, eligible: Boolean(found?.name) && !found?.private,
        package: found?.name ? { name: found.name, version: found.version } : null,
        selected: spans ? Boolean(wp.spec.publish?.repositories?.includes(source.id)) : Boolean(wp.spec.publish) };
    }));
    const tokenEnv = wp.spec.publish?.tokenEnv ?? "DEVSTUDIO_NPM_TOKEN";
    // where else a registry token is set; which one a delivery uses depends on where its step runs (never the value)
    const tokenSecrets = secrets.list().filter(info => info.name === "registry-token").map(info => info.scope);
    return { publish: wp.spec.publish ?? null, spans, repositories, eligible: repositories.some(r => r.eligible), editable: !plan.approved,
      package: !spans ? repositories[0].package : null, tokenEnv, tokenSet: Boolean(process.env[tokenEnv]), tokenSecrets };
  }

  // ───────── conformance fixtures ─────────
  async function bootstrapFixtures(names = ["node-service", "customer-platform", "python-app", "conflicting-deps", "swift-app", "legacy-dotnet", "empty-repo"]) {
    const root = ensureDir(resolve(dataDir, "repos"));
    const out: Repository[] = [];
    for (const name of names) {
      const dest = resolve(root, name);
      if (!existsSync(dest)) {
        mkdirSync(dest, { recursive: true });
        if (name !== "empty-repo") cpSync(resolve(ROOT, "fixtures", name), dest, { recursive: true });
        if (name !== "legacy-dotnet") {
          await git(dest, "init", "-q", "-b", "main");
          if (name !== "empty-repo") {
            await git(dest, "add", "-A");
            await git(dest, "-c", "user.name=fixture", "-c", "user.email=fixture@devstudio.local", "commit", "-q", "-m", "initial fixture commit");
          }
        }
        if (name === "node-service") { appendFileSync(resolve(dest, "README.md"), "\nUser's uncommitted note — must be preserved.\n"); writeFileSync(resolve(dest, "scratch.txt"), "untracked user file\n"); }
      }
      const repo = await registerRepository(dest, name, name === "legacy-dotnet" ? {} : {});
      await inspectRepository(repo.id);
      out.push(repo);
    }
    return out;
  }

  async function runPreviewFixture(by?: string) {
    const [repo] = await bootstrapFixtures(["empty-repo"]);
    const initiative = await createInitiative("UI preview fixture", "Build a static requirements overview from sample data.",
      [repo.id], "bootstrap", { test: "grep -q 'Requirements overview' preview.html",
        preview: { path: "dist/index.html", build: "mkdir -p dist && cp preview.html dist/index.html" } });
    const plan = await planInitiative(initiative.id);
    const [work] = plan.packages;
    const html = readFileSync(resolve(ROOT, "fixtures/ui-preview/index.html"), "utf8");
    work.spec.execution.fixture = { edits: [{ path: "preview.html", content: html }] };
    approvePlan(plan.id, by);
    return engine.dispatch(plan.id, work.metadata.id, { harness: "fixture", runnerId: local.runnerId });
  }

  async function approveContract(planId: string, contract: string, by = "studio-user") {
    const plan = store.state.plans[planId];
    if (!plan?.approved || plan.approvedDigest && plan.approvedDigest !== approvedPlanDigest(plan) || !plan.solutionDesign.contracts.includes(contract)) throw new Error("contract must be declared in an approved plan");
    const path = contract.replace(/\/\*\*$/, "");
    const matches = [];
    for (const { id, baseline, snapshotId } of new Map(plan.packages.flatMap(w => w.spec.repositories).map(r => [r.id, r])).values()) {
      const snapshot = snapshotId ? store.state.snapshots[snapshotId] : Object.values(store.state.snapshots).find(s => s.repositoryId === id && s.commitSha === baseline);
      const repo = store.state.repositories[id];
      const tree = await checkedGit(snapshot?.sourcePath ?? repo.path, "--literal-pathspecs", "ls-tree", "-rz", baseline, "--", path);
      if (tree) {
        const source = snapshot?.sourcePath ?? repo.path;
        const files = [];
        for (const entry of tree.split("\0").filter(Boolean)) {
          const [header, file] = entry.split("\t");
          const blob = /^100(?:644|755) blob ([a-f0-9]+)$/.exec(header)?.[1];
          if (!file || !blob) throw new Error("contract must contain regular files");
          const contents = await git(source, "cat-file", "blob", blob);
          if (contents.code) throw new Error(`cannot read contract file ${file}`);
          files.push({ path: file, blob, contents: contents.stdout });
        }
        matches.push({ repositoryId: id, baseline, tree, files });
      }
    }
    if (matches.length !== 1) throw new Error("contract must resolve in exactly one approved source snapshot");
    const artifact = artifacts.putJson({ planId, revision: plan.revision, contract, ...matches[0] });
    const approval = { digest: digestOf({ planId, revision: plan.revision, contract, ...matches[0] }), by, at: nowIso(), artifactRef: artifact.uri };
    store.mutate(() => { (plan.contractApprovals ??= {})[contract] = approval; });
    ledger.emitEvent({ eventType: "contract.approved", initiativeId: plan.initiativeId, actor: { type: "human", identity: by }, payload: { planId, contract, ...approval }, artifactRefs: [artifact.uri] });
    return approval;
  }

  async function gc() {
    const removed: string[] = [];
    const expired = objects.sweep();
    if (expired) removed.push("expired workspace objects: " + expired);
    for (const ex of Object.values(store.state.executions)) {
      if (!ex.workspaceId || !["Cancelled", "Failed", "Interrupted"].includes(ex.state)) continue;
      const delivered = store.state.packageStates[packageKey(ex.planId, ex.workPackageId)]?.state === "Delivered";
      if (!delivered && ex.state !== "Cancelled" && ex.state !== "Failed") continue;
      const wp = store.state.plans[ex.planId]?.packages.find(w => w.metadata.id === ex.workPackageId);
      const repo = store.state.repositories[wp?.spec.repositories[0].id ?? ""];
      if (await workspaces.cleanup(ex.workspaceId, repo?.path)) removed.push(ex.workspaceId);
    }
    return removed;
  }

  const hb = hosted ? undefined : setInterval(() => store.mutate(s => { for (const id of localIds) if (id && s.runners[id]) s.runners[id].lastHeartbeat = nowIso(); }), 15_000); hb?.unref();
  managedPool?.start(message => console.error(message));
  return { hosted, managedPool, dataDir, store, ledger, artifacts, registry, prompts, secrets, credentials, environments, scope, github, models /* wave2-B2 */, toolConnections /* wave3-B2 */, policy, harnesses, runtimes, remoteJobs, refreshDocker, dockerCaps, local, runnerInventory, factory, leases, workspaces, supervisor, engine, integration, reconciled, groupsResumed,
    stopHeartbeat: () => { managedPool?.stop(); clearInterval(hb); githubCi.stop(); githubMerge.stop(); }, githubSettings, selectGitHub, githubCi,
    plannerRoutes, // wave3-B3
    githubMerge, mergesReconciled, // wave3-B1
    harnessAvailability, registerRepository, inspectRepository, snapshotRepository, analyzeRepository,
    rkpModels: () => hosted ? Promise.resolve({ available: false, decisionModels: [], llmModel: null }) : rkpCompiler.models(),
    rkpScanners: () => hosted ? Promise.resolve({ available: false, scanners: [] }) : rkpCompiler.scanners(),
    folders: (path?: unknown) => browseLocalFolders(process.env.DEVSTUDIO_FOLDER_ROOT ?? resolve(ROOT, ".."), path),
    repositorySourceOptions: (id: string, branch?: unknown) => {
      const repo = store.state.repositories[id];
      if (!repo) throw new Error("unknown repository");
      return sourceOptions(repo, branch);
    },
    createInitiative, planInitiative, trialPlanning, planningInputFor, briefChoice, revisePlanWithEvidence, approvePlan, setPublishing, publishing, setComplexity, modelTiers, setModelTiers, plannedTiers, approveContract, bootstrapFixtures, runPreviewFixture, gc, run };
}
