/**
 * Canonical domain contracts — SDLC Dev Studio v1.0
 * Spec references are given as §<section>.
 * All subsystems communicate exclusively through these contracts.
 */

export const API_VERSION = "devstudio/v1";
export const COMPILER_VERSION = "env-compiler/1.0.0";

// ───────────────────────── Common ─────────────────────────
export interface VersionedRef { id: string; revision: number }
export interface ArtifactRef { uri: string; digest: string; mediaType: string; size: number }
export type Platform = { os: "linux" | "windows" | "darwin"; architecture: "amd64" | "arm64" };
export const platformKey = (p: Platform) => `${p.os}-${p.architecture}`;

// ───────────────────────── Repository intelligence (§5, §9) ─────────────────────────
export type FactClassification = "declared" | "observed" | "inferred" | "approved";
export type RequiredFor = "build" | "runtime" | "test" | "development" | "deployment";
export interface PlatformConstraint { os?: string; architecture?: string }

/** §9.2 */
export interface DependencyFact {
  id: string;
  capability: string;
  versionConstraint?: string;
  source: { repositoryId: string; commitSha: string; path: string; lineRange?: [number, number] };
  classification: FactClassification;
  requiredFor: RequiredFor;
  confidence?: number;
  conditions?: PlatformConstraint[];
  note?: string;
}

export interface Repository {
  id: string;
  name: string;
  path: string;
  kind: "git" | "directory";
  registeredAt: string;
  readOnly?: boolean;
  restricted?: boolean;
  /** Platform-created (for example a shared workspace); never listed to users or offered for tasks. */
  internal?: boolean;
}

export interface GitTopology {
  isGit: boolean;
  head?: string;
  branch?: string;
  branches: string[];
  remotes: { name: string; url: string }[];
  worktrees: string[];
  dirty: boolean;
  untracked: string[];
  modified: string[];
  submodules: string[];
  shallow: boolean;
  lfs: boolean;
  empty: boolean;
}

export interface RepositorySnapshot {
  sourcePath?: string;
  profile?: RepositoryProfile;
  id: string;
  repositoryId: string;
  commitSha: string;
  /** content digest of the captured tree (covers non-git directories and preserved user changes) */
  treeDigest: string;
  includesUncommitted: boolean;
  createdAt: string;
  strategy: RepositoryStrategy;
  branch?: string;
}

export interface TaskSource { branch?: string; folder?: string }
export interface TaskTarget { repositoryId?: string; branch?: string }
export interface PinnedTaskTarget {
  repositoryId: string;
  branch?: string;
  expectedHead?: string;
  baseHead?: string;
}

export type RepositoryScenario =
  | "empty" | "non-git" | "clean" | "dirty" | "monorepo" | "polyrepo" | "submodules" | "lfs"
  | "shallow" | "read-only" | "restricted" | "legacy" | "hardware-dependent" | "local-only";

export interface RepositoryStrategy {
  scenarios: RepositoryScenario[];
  checkout: "worktree" | "clone" | "snapshot-copy" | "read-only";
  delivery: "pull-request" | "local-commit" | "patch-bundle" | "proposal-only";
  notes: string[];
}

/** RepositoryProfile — discovered architecture and dependency information */
export interface RepositoryProfile {
  repositoryId: string;
  commitSha: string;
  scannedAt: string;
  languages: string[];
  frameworks: string[];
  buildSystems: string[];
  packageManagers: string[];
  modules: { path: string; kind: string; name: string }[];
  services: { name: string; image?: string; source: string }[];
  agentInstructions: string[];
  ciSystems: string[];
  facts: DependencyFact[];
  conflicts: FactConflict[];
  git: GitTopology;
  strategy: RepositoryStrategy;
  summary: string;
}

export interface FactConflict {
  capability: string;
  facts: { constraint?: string; path: string; classification: FactClassification }[];
  resolutionOptions: string[];
}

export const RKP_DECISION_MODELS = ["jev", "microsoft-decision", "cohere-rerank", "azure-openai"] as const;
export const RKP_LLM_TASKS = ["behavior", "business-rules", "both"] as const;
export interface RkpOptions {
  decisionModel?: typeof RKP_DECISION_MODELS[number];
  llm?: typeof RKP_LLM_TASKS[number];
}
export interface RkpModelOptions {
  available: boolean;
  decisionModels: { id: NonNullable<RkpOptions["decisionModel"]>; model: string }[];
  llmModel: string | null;
}
export interface RkpScannerCatalog {
  available: boolean;
  scanners: { id: string; version: string; family: string; platformPack?: string }[];
}
export interface RkpScannerRun {
  id: string;
  version: string;
  files: number;
  observations: number;
  supersededFiles: number;
  supersededObservations: number;
  diagnostics: number;
  kinds: Record<string, number>;
}
export interface RkpScannerFinding {
  kind: string;
  label?: string;
  path: string;
  line: number;
  endLine: number;
  evidenceId: string;
  excerpt: string;
  masked: boolean;
  truncated: boolean;
}
export interface RkpScannerRunIndex {
  scanner: RkpScannerRun;
  evidenceRef: string;
}
export interface RkpSummary {
  models: { decision?: string; llm?: string };
  topology?: string;
  kinds: Record<string, number>;
  coverage: Record<string, { numerator: number; denominator: number }>;
  decisions: Record<string, number>;
  abstentions: Record<string, number>;
  components: { name: string; root: string; kind: string; status: string; language?: string; decisionId?: string; evidenceIds: string[];
    citations?: { path: string; line: number }[] }[];
  groups?: Record<string, { total: number; items: { id: string; name: string; kind: string; citations: { path: string; line: number }[] }[] }>;
}
export interface RepositoryKnowledgeRef {
  id: string;
  repositoryId: string;
  commitSha: string;
  rkpHash: string;
  summaryRef: string;
}
export interface RepositoryKnowledge extends RepositoryKnowledgeRef {
  snapshotId: string;
  manifestRef: string;
  scannersRef?: string;
  engineVersion: string;
  status: "complete" | "partial";
  counts: Record<string, number>;
  options: RkpOptions;
  createdAt: string;
}

// ───────────────────────── Planning (§6) ─────────────────────────
export type DependencyKind = "contract" | "artifact" | "implementation" | "resource" | "verification" | "approval" | "release";

export interface WorkPackage {
  apiVersion: typeof API_VERSION;
  kind: "WorkPackage";
  metadata: { id: string; initiativeId: string; revision: number };
  spec: {
    title: string;
    type: "implementation" | "analysis" | "testing" | "e2e" | "data" | "bootstrap" | "repair";
    /**
     * The first entry is the primary repository. A step with more than one entry changes all of them in one shared workspace
     * (scope globs are then prefixed with each repository's directory); `verifyCommand` here is that repository's own check.
     */
    repositories: { id: string; baseline: string; snapshotId?: string; branch?: string; folder?: string; verifyCommand?: string; /** directory in the shared workspace; set when the step spans repositories */ dir?: string }[];
    /** Explicit, approval-locked Studio tools. An absent list grants no tool access. */
    toolGrants?: { id: string; version: number; schemaDigest?: string; required?: boolean }[];
    target?: PinnedTaskTarget;
    objective: string;
    dependencies: { package: string; condition: string; kind?: DependencyKind; contract?: string }[];
    scope: { writable: string[]; protected: string[] };
    workflow?: Workflow;
    skillLock?: SkillLockEntry[];
    // wave2-B4: the skills this step took from a project or repository skill profile, in order (also in skills and skillLock)
    profileSkills?: ProfileSkillOrigin[];
    checks?: WorkflowChecks;
    repositoryKnowledge?: RepositoryKnowledgeRef;
    output?: "change" | "report";
    /**
     * Publish this step's repository as a package once it is delivered (the package.json at its root). The registry is named
     * here and nowhere else; nothing is published without it. The version in package.json must not already exist.
     */
    publish?: {
      registry: string; tokenEnv?: string; tag?: string;
      /** For a step over several repositories: which of them are packages. Omitted for a one-repository step. */
      repositories?: string[];
      /** Set only while the step runs in a shared workspace: the directories that hold the packages. */
      dirs?: string[];
    };
    skills: string[];
    capabilities: string[];
    acceptance: string[];
    /** How hard the step is: picks the model tier its agent runs on. The planner rates it; a person may change it before approval. */
    complexity?: PackageComplexity;
    execution: {
      preferredHarness: HarnessId;
      fallbackHarnesses: HarnessId[];
      maxAttempts: number;
      timeoutMinutes: number;
      workloadProfile?: WorkloadProfileId;
      isolation?: "standard" | "dedicated";
      network?: "restricted" | "approved-registry" | "approved-model-endpoints" | "open";
      /**
       * Model and effort the agent runs with. Normally left unset on a plan: each attempt fills them from the model tier
       * table for its harness and tier, and the adapter passes them on the command line. A value set on the plan wins over the table.
       */
      model?: string;
      effort?: string;
      /** explicit reservation override (calibrated sizing, §21.1) */
      resources?: { cpu?: number; memoryGB?: number; diskGB?: number };
      /** conformance-fixture script (only honoured by the fixture harness) */
      fixture?: { acp?: { skillInventory?: "valid" | "plain" | "collision" | "rotate" | "revoke" | "wrong-digest" | "wrong-path" | "tamper" | "no-load";
        permissions?: boolean; children?: boolean; stopReason?: "refusal" | "max_tokens" | "max_turn_requests" | "cancelled"; stalledChild?: boolean;
        /** keep working after session/cancel, so an interrupt is never acknowledged */ ignoreCancel?: boolean };
        edits?: { path: string; content: string; append?: boolean }[]; requestExpansion?: string; expansionReason?: string; hangSeconds?: number; violateScope?: string; crashAfterFirstEdit?: boolean; exitCode?: number; stepDelayMs?: number; report?: unknown;
        /** write the launch prompt and TASK.md, as the agent received them, to these files */
        recordPrompt?: { prompt?: string; task?: string };
        /** the arguments the fixture agent sends to each Studio tool it calls, by tool name; a tool not listed gets `{}` */
        toolArguments?: Record<string, Record<string, unknown>> };
    };
    delivery: { strategy: "integration-queue" | "independent-pr" | "local-commit" | "patch"; approvalRequired: boolean };
    /** optional: a command that validates the package (e.g. "npm test") */
    verifyCommand?: string;
  };
}

/** Complexity of a work package, which is also the model tier its agent runs on. */
export const COMPLEXITY_LEVELS = ["low", "medium", "high"] as const;
export type ComplexityLevel = typeof COMPLEXITY_LEVELS[number];
export interface PackageComplexity {
  level: ComplexityLevel;
  /** one line on why */
  reason: string;
  /** who set it: the model planner, the standard (heuristic) plan, or a person before approval */
  source: "planner" | "default" | "person";
}
/** Model and effort for one harness at one tier. An empty field means the harness's own default. */
export interface ModelTierChoice { model?: string; effort?: string }
/** The model tier table: per harness, the model and effort for each complexity level. */
export type ModelTierTable = Partial<Record<HarnessId, Partial<Record<ComplexityLevel, ModelTierChoice>>>>;
/**
 * Where an attempt's model and effort came from, most specific first: values pinned on the package, the defaults of the runner
 * it landed on, the defaults of the environment (a runtime, optionally narrowed to one runner pool) it landed in, then the
 * tier table in Settings (or its built-in defaults).
 */
export type ModelTierSource = "package" | "runner" | "environment" | "table"
  /** wave1-B: the table came from the task's repository, project or Studio workspace defaults (scoped settings) */
  | "repository" | "project" | "workspace"
  /** wave2-B2: the tier table of the execution profile the plan was made with */
  | "profile";

/**
 * A named place where work runs: one runtime, optionally narrowed to one runner pool. A step lands in the environment that
 * matches its runtime and its runner's pool, else in the one for its runtime alone. It can carry model-tier defaults and
 * secrets (stored apart from this record; only whether one is set is ever shown).
 */
export interface RunEnvironment {
  id: string;
  name: string;
  runtime: "native" | "docker" | "remote";
  pool?: string;
  /** Model-tier defaults for steps that land here, over the global table and under a runner's own defaults. */
  modelTiers?: ModelTierTable;
  createdAt: string;
  createdBy: string;
}

export type WorkPackageState =
  | "Planned" | "Ready" | "Provisioning" | "Running" | "Verifying" | "IntegrationQueued" | "Integrated" | "Delivered"
  | "Blocked" | "ApprovalRequired" | "Interrupted" | "RepairRequired" | "Cancelled" | "Failed";

export const WORKFLOWS = ["feature", "bootstrap", "fix", "modernization", "performance", "migration", "conversion", "review", "audit", "demo"] as const;
export type Workflow = typeof WORKFLOWS[number];
export interface WorkflowChecks {
  test?: string;
  preview?: { path: string; build?: string };
  probe?: string;
  targetProbe?: string;
  sourceProbe?: string;
  prepare?: string;
  recover?: string;
  compatibility?: { name: string; command: string }[];
  tolerance?: number;
  inputFiles?: string[];
  /** Content-addressed expected records checked independently of rehearsal probes. */
  expectedInventory?: string;
  samples?: number;
  metricUnit?: string;
  expectedFailure?: string;
  testFiles?: string[];
  minimumImprovementPct?: number;
  direction?: "lower" | "higher";
  controls?: string[];
  services?: string[];
  migrationOrder?: string[];
  byRepository?: Record<string, Omit<WorkflowChecks, "byRepository" | "migrationOrder">>;
}
export interface Initiative {
  /** opt in to model-assisted decomposition into several work packages (change-producing workflows only) */
  decompose?: boolean;
  workflow?: Workflow;
  checks?: WorkflowChecks;
  /** `null` is an explicit "do not study the code", which overrides a project or workspace default */
  rkp?: RkpOptions | null;
  sources?: Record<string, TaskSource>;
  target?: TaskTarget;
  id: string;
  title: string;
  objective: string;
  repositoryIds: string[];
  createdAt: string;
  status: "draft" | "planned" | "approved" | "executing" | "delivered" | "cancelled";
  planId?: string;
  /** The project this task belongs to. Records made before projects existed have none and resolve to `DEFAULT_PROJECT_ID`. */
  projectId?: string;
  /** wave2-B2: an execution profile chosen for this task, over its project's and workspace's defaults */
  executionProfile?: string;
  /** wave3-B3 (review fix): a planning route chosen for this task, over its repository's, project's and workspace's */
  plannerRoute?: PlannerRoute;
}

// ───────────────────────── Studio scope (wave 1, track B2) ─────────────────────────
/**
 * A Studio workspace owns projects, access and integration bindings. It is a control-plane scope, not an execution
 * checkout: `ExecutionAttempt.workspaceId` already names the isolated checkout of an attempt, so scope records use
 * `studioWorkspaceId`. The local edition starts with one workspace and one project, both with id "default"; records made
 * before scopes existed belong to them.
 */
export const DEFAULT_STUDIO_WORKSPACE_ID = "default";
export const DEFAULT_PROJECT_ID = "default";

/** The settings that resolve through scopes, most specific first: task → repository → project → workspace → installation → seed. */
export const SCOPED_SETTING_KEYS = ["planningVariant", "briefVariant", "modelTiers", "rkp", "decompose",
  "harnessIntegrations", // wave2-B3
  "skillProfile", // wave2-B4
  "executionProfile", // wave2-B2
  "approvalTimeoutMinutes", // wave3-B4
  "plannerRoute", // wave3-B3
] as const;
export type ScopedSettingKey = typeof SCOPED_SETTING_KEYS[number];
/** Defaults a scope sets. A key left out inherits from the next broader scope; `rkp: null` means "do not study the code". */
export interface ScopedDefaults {
  /** a named variant of `planning.decompose`; unset means the active revision */
  planningVariant?: string;
  /** a named variant of `dispatch.task-brief`; unset means the active revision */
  briefVariant?: string;
  modelTiers?: ModelTierTable;
  rkp?: RkpOptions | null;
  decompose?: boolean;
  // wave2-B3: each harness's integration and protocol (docs/wave2-workchunks.md §3). The YAML `harnessSettings` is the seed;
  // a scope that names a harness replaces the broader scope's choice for that harness.
  harnessIntegrations?: HarnessIntegrationSettings;
  // wave2-B4
  /** ordered domain skills a project's or repository's change steps lock after their workflow skill (set at project or repository scope) */
  skillProfile?: SkillProfileEntry[];
  /** wave2-B2: the ID of an execution profile in the scope's Studio workspace */
  executionProfile?: string;
  /**
   * wave3-B4: minutes an agent's permission request waits for an answer before Studio refuses it. Never later than the
   * attempt's own time limit. The seed is DEFAULT_APPROVAL_TIMEOUT_MINUTES.
   */
  approvalTimeoutMinutes?: number;
  /** wave3-B3: where a task's plan comes from when it is broken into steps; unset means an installed harness, as before */
  plannerRoute?: PlannerRoute;
}
// wave3-B3: planner routes (docs/runtime-expansion-plan.md Phase 3)
/**
 * Where a project's plans come from, as the scoped setting `plannerRoute`. `harness` runs an installed Pi, Claude or Codex CLI
 * over a read-only snapshot (one named harness, or the usual preference). `api` sends the planning prompt, with no tools, to
 * a model connection's Responses (OpenAI) or Messages (Anthropic) API; `allowHarnessFallback` lets a failed API route fall
 * back to the harness route. `DEVSTUDIO_PLANNER_HARNESS` still overrides either, as an operator setting.
 */
export type PlannerRoute = { kind: "harness"; harness?: HarnessId }
  | { kind: "api"; connectionId: string; model: string; allowHarnessFallback?: boolean };
/** What a plan records of the route it came from. Never a key. */
export interface PlanPlannerRoute {
  kind: "harness" | "api";
  /** the scope that chose the route, or "operator" for DEVSTUDIO_PLANNER_HARNESS */
  source: SettingScope | "operator";
  /** api: the connection, its provider and the origin the prompt was sent to */
  connectionId?: string;
  provider?: ModelProvider;
  origin?: string;
  /** api: the model asked for, and the model the provider said answered */
  model?: string;
  reportedModel?: string;
  /** the harness that answered (the harness route, or the fallback) */
  harness?: string;
  /** an API route that failed, and either fell back to the harness route or left the standard plan: why */
  fallbackReason?: string;
}
// wave3-B4: approval expiry (docs/workchunk-w3b-merge-requests-planning.md, B4)
export const DEFAULT_APPROVAL_TIMEOUT_MINUTES = 30;
/** What Studio records, and answers a late reply with, when nobody answered a permission request before it expired. */
export const APPROVAL_EXPIRED_REASON = "no one answered in time";
// wave2-B3
export type HarnessIntegrationSettings = Partial<Record<HarnessId, { integration?: "auto" | HarnessIntegrationId; protocol?: "cli" | "acp" | "auto" }>>;
// wave2-B4: project skill profiles (docs/harness-skills-catalog.md §3)
/** One skill of a profile: a registered skill ID and, for a bundled skill, the binding policy its lock starts with. */
export interface SkillProfileEntry { skill: string; bindingPolicy?: SkillBindingPolicy }
/** Where a step's profile skill came from. */
export interface ProfileSkillOrigin { skill: string; source: "repository" | "project"; sourceId: string; revision: string }
export type SettingScope = "task" | "repository" | "project" | "workspace" | "installation" | "seed";
/** A broader scope's policy: the key takes that scope's value and narrower scopes (and tasks) cannot change it. */
export interface SettingLock { reason: string; by: string; at: string }
/** Who last changed a scope's defaults; `revision` guards writes (a stale revision is rejected for reload-and-compare). */
export interface ScopedSettingsRecord {
  defaults: ScopedDefaults;
  locks?: Partial<Record<ScopedSettingKey, SettingLock>>;
  revision: number;
  updatedAt?: string;
  updatedBy?: string;
}

export interface StudioWorkspace {
  id: string;
  name: string;
  createdAt: string;
  createdBy: string;
  settings: ScopedSettingsRecord;
}

/** A named, ordered set of repositories inside one Studio workspace, with defaults for the tasks made in it. */
export interface Project {
  id: string;
  studioWorkspaceId: string;
  name: string;
  /** member repositories, in the order a person arranged them */
  repositoryIds: string[];
  createdAt: string;
  createdBy: string;
  /** guards changes to the name and membership */
  revision: number;
  settings: ScopedSettingsRecord;
  /** wave3-B2: the workspace-approved tool connections this project's steps may read through (`ToolConnection.id`) */
  toolConnectionIds?: string[];
}

/** One resolved setting, with where it came from (`GET /api/effective-settings`). */
export interface EffectiveSetting<T = unknown> {
  key: ScopedSettingKey;
  value: T;
  source: SettingScope;
  /** the record that supplied it: a repository, project or workspace id, the initiative for "task" */
  sourceId?: string;
  /** that record's settings revision ("seed" for the shipped value) */
  revision: string;
  lock?: SettingLock & { scope: SettingScope; scopeId: string };
  /** what the value would be without the most specific layer: shown as the inherited value beside an override */
  inherited?: { value: T; source: SettingScope; sourceId?: string };
  /** repositories of one task that disagree on this setting; the first in task order wins */
  conflicts?: { repositoryId: string; value: T }[];
}

export interface PlanEvidenceSource {
  scannerId: string;
  evidenceId: string;
  path: string;
  line: number;
  label: string;
}
export interface PlanEvidenceStep {
  title: string;
  action: string;
  acceptance: string;
  evidence: PlanEvidenceSource[];
}
export interface PlanEvidenceRevision {
  basePlanId: string;
  knowledgeId: string;
  summary: string;
  steps: PlanEvidenceStep[];
  rehearsalInventory?: RehearsalInventory;
}

export type RehearsalInventoryRecord = Record<string, unknown> & { id: string };
export interface RehearsalInventory {
  name: string;
  records: RehearsalInventoryRecord[];
}

export interface ExecutionTarget { runnerId: string; runtime: RuntimeKind; platform: Platform }

export interface ExecutionPlan {
  executionTarget?: ExecutionTarget;
  id: string;
  initiativeId: string;
  revision: number;
  approved: boolean;
  approvedBy?: string;
  approvedDigest?: string;
  createdAt: string;
  solutionDesign: { summary: string; components: string[]; decisions: string[]; contracts: string[];
    scannerEvidence?: { knowledge: RepositoryKnowledgeRef; steps: PlanEvidenceStep[] } };
  packages: WorkPackage[];
  planner: string;
  conflicts: ScopeConflict[];
  contractApprovals?: Record<string, { digest: string; by: string; at: string; artifactRef: string }>;
  /** Prompt templates the planner used (docs/prompt-plan.md §3.4). Set when a model proposed the plan. */
  promptRefs?: PromptRef[];
  /** The rendered planning prompt and the model's raw reply, as content-addressed artifacts. */
  planningArtifacts?: { prompt: string; reply?: string };
  /** The named planning-prompt variant chosen on Analyse & plan, when not the active revision (docs/prompt-plan.md §4.5). */
  promptVariant?: string;
  /** wave2-B2: the execution profile the plan was made with, pinned. The approved digest covers it only when present. */
  executionProfile?: PlanExecutionProfile;
  /** wave3-B3: the planning route a model-proposed plan came from. Absent on older plans and on plans not broken into steps. */
  plannerRoute?: PlanPlannerRoute;
}

/** One revision of a prompt template: revision 0 is the seed in git, later ones are saved in the Studio. */
export interface PromptRef { id: string; revision: number; digest: string }
/**
 * The task brief, rendered once on the control plane during Hydrating and carried in the context bundle. Harnesses, local
 * or on a remote runner, use this text instead of rendering the brief again, so TASK.md and the prompt cannot drift apart.
 */
export interface RenderedBrief {
  /** .devstudio/TASK.md: the brief with the isolated-services note */
  text: string;
  /** what a CLI harness is started with: `text` inside dispatch.launch-wrapper */
  launchPrompt: string;
  /** report workflows on Codex: the brief asking for the report in the final reply (App Server) */
  replyText?: string;
  /** report workflows on Codex exec: `launchPrompt` with dispatch.codex-report-suffix */
  codexReportPrompt?: string;
  /** dispatch.task-brief */
  promptRef: PromptRef;
  /** every dispatch template in force for the attempt */
  promptRefs: PromptRef[];
}

export interface ScopeConflict { a: string; b: string; kind: "path" | "protected" | "resource" | "manifest"; detail: string }

// ───────────────────────── Agent / skill / capability (§4.1) ─────────────────────────
export type HarnessId = "codex" | "claude" | "opencode" | "pi" | "fixture";
export const integrationLabels = {
  "claude.cli": "Streaming CLI (claude -p --output-format stream-json) · Agent SDK planned",
  "claude.agent-sdk": "Claude Agent SDK (planned)",
  "claude.acp": "Claude Agent ACP (stdio)",
  "codex.app-server": "App Server (JSON-RPC)",
  "codex.exec": "Headless CLI (codex exec --json)",
  "opencode.cli": "Headless CLI (opencode run --format json) · OpenCode server planned",
  "opencode.acp": "OpenCode ACP (stdio JSON-RPC)",
  "pi.acp": "Pi ACP (opt-in stdio bridge)",
  "pi.cli": "CLI (pi --mode json -p) · Pi RPC planned",
  "fixture.cli": "Fixture RPC (stdio JSONL)",
  "fixture.acp": "Scripted ACP fixture (stdio JSON-RPC)",
} as const;
export type HarnessIntegrationId = keyof typeof integrationLabels;

export interface HarnessSettings {
  integration: "auto" | HarnessIntegrationId;
  protocol: "cli" | "acp" | "auto";
}
// wave2-B3: how an instruction reaches a running agent. `now` joins the open turn (Codex App Server `turn/steer`),
// `next-turn` is the next prompt of the same session (ACP), `interrupt` stops the open turn and prompts with it (ACP), and
// `next-attempt` waits for a new attempt's brief (headless CLIs, or an attempt that is not running).
export type SteeringMode = "now" | "next-turn" | "interrupt" | "next-attempt";
export interface SteeringChoice { mode: SteeringMode; instruction: string; by: string; at: string; delivery: "live" | "next-attempt" }

export interface LaunchDescriptor {
  readonly v: 1;
  readonly harness: HarnessId;
  readonly integrationId: HarnessIntegrationId;
  readonly requirement: "auto" | "required";
  readonly expectedVersion?: string;
  readonly contextDigest: string;
}
export interface AgentSpec { role: string; harness: HarnessId; model?: string; skills: string[]; capabilities: string[] }
export interface SkillSpec {
  id: string;
  version: string;
  description: string;
  requires: Requirement[];
  procedure: string[];
  verifier?: string;
  workflow?: Workflow;
  inputs?: (keyof Omit<WorkflowChecks, "byRepository" | "migrationOrder">)[];
  output?: "change" | "report";
  /**
   * The bundle that carries this skill natively: a directory under registries/skills/bundles whose name is the SKILL.md
   * `name`. Absent for skills that exist only as brief text, which is every skill a plan locked before bundles existed.
   */
  bundle?: string;
  /**
   * For a domain skill: the workflows whose plans lock it after their workflow skill (wave 1 B4, e.g. review.code for
   * review). The workflow skill's own entry and digest are unchanged; the domain skill is an additional lock entry.
   */
  workflows?: Workflow[];
}

// ───────── Skill bundles, bindings and evidence (wave 1 B3; docs/skill-acp-alignment-plan.md §2) ─────────
/** Where a bundle's content came from. Published support and Studio certification are separate facts (catalog §1). */
export type SkillBundleOrigin = "bundled" | "upstream-package" | "studio-authored";
/** skill-file: the harness discovers a staged SKILL.md; native-workflow: a documented command or RPC; task-brief: the locked procedure as prompt text. */
export type SkillBindingKind = "skill-file" | "native-workflow" | "task-brief";
/** How an approved plan lets a skill run when no native binding is eligible: stop before launch, or run the procedure from the task brief and say so. */
export type SkillBindingPolicy = "native-required" | "brief-fallback-allowed";

/** One approved way a harness integration can use a bundle. */
export interface SkillBinding {
  harness: HarnessId;
  integrationId: HarnessIntegrationId;
  kind: SkillBindingKind;
  /** the name the harness knows the skill by; the bundle directory name unless set */
  nativeName?: string;
  /** checkout-relative directory the bundle is staged into, from the discovery table (packages/skills/discovery.ts) */
  stagedPath?: string;
  /** discovery: the harness finds the staged SKILL.md itself; command / typed-input / rpc: an explicit native call; brief: prompt text */
  invocation: "discovery" | "command" | "typed-input" | "rpc" | "brief";
  /** tools the harness needs to load or follow the skill, e.g. Read */
  requiredTools?: string[];
}

/** A file of a bundle as approved: its path inside the bundle and the SHA-256 of its bytes. */
export interface SkillBundleFile { path: string; sha256: string; size: number; role: "skill" | "reference" | "script" }

/** Frontmatter or body content that changes what a harness may do beyond reading instructions; must fit execution policy. */
export interface SkillProposedBehaviour { field: "allowed-tools" | "hooks" | "model" | "fork" | "dynamic-command"; value: string }

/** A reviewed SKILL.md bundle (registries/skills/bundles/<id>/), content-addressed by `bundleDigest`. */
export interface SkillBundle {
  /** directory name, equal to the SKILL.md `name` */
  id: string;
  /** canonical dotted skill ID in registries/skills/skills.yaml */
  skillId: string;
  description: string;
  origin: SkillBundleOrigin;
  /** upstream commit or release, or the Studio revision that authored it */
  sourceRevision: string;
  license: string;
  /** digestOf(the canonical bundle snapshot): file bytes plus the manifest. The artifact store keeps the snapshot under this digest. */
  bundleDigest: string;
  files: SkillBundleFile[];
  bindings: SkillBinding[];
  /** default policy for a new lock entry; an approver may change it before approval */
  bindingPolicy: SkillBindingPolicy;
  proposedBehaviour: SkillProposedBehaviour[];
}

/** An approved skill in a work package. `bundleDigest` and `bindingPolicy` sit outside `digest`, so plans locked before bundles keep their digests. */
export type SkillLockEntry = SkillSpec & { digest: string; bundleDigest?: string; bindingPolicy?: SkillBindingPolicy };

/** One binding considered for an attempt, and why it was or was not used. */
export interface SkillBindingCandidate { binding: SkillBinding; outcome: "chosen" | "unavailable" | "downgraded"; reason: string }

/**
 * What happened to one bundled skill in one attempt. Four separate facts: staged, advertised, invocation and verified.
 * Each says what it is based on; nothing is inferred from another fact.
 */
export interface SkillEvidence {
  skillId: string;
  version: string;
  digest: string;
  bundleDigest: string;
  bindingPolicy: SkillBindingPolicy;
  integrationId: HarnessIntegrationId;
  resolution: {
    route: "native" | "task-brief" | "blocked";
    binding?: SkillBinding;
    candidates: SkillBindingCandidate[];
    /** set when the skill runs from the task brief although the policy allowed a native binding to be tried */
    fallbackReason?: string;
    blockedReason?: string;
  };
  staged: { state: "staged" | "not-staged"; path?: string; digest?: string; readOnly?: boolean; intactAfterRun?: boolean; detail: string };
  advertised: { state: "advertised" | "not-advertised" | "not-observable"; detail: string };
  invocation: { requested: boolean; requestedVia?: string; observed: "observed" | "not-observed" | "not-observable"; proof?: string; detail: string };
  verified: { state: "passed" | "failed" | "not-run"; verifier?: string; detail: string };
}

// ───────────────────────── Environment Factory (§7–§16) ─────────────────────────
export type RequirementSourceKind = "repository" | "work-package" | "harness" | "skill" | "capability" | "policy" | "component" | "expansion";

/** EnvironmentRequirement — required environmental property */
export interface Requirement {
  capability: string;
  versionConstraint?: string;
  optional?: boolean;
  requiredFor?: RequiredFor;
  classification?: FactClassification;
  source?: { kind: RequirementSourceKind; ref: string; path?: string; lineRange?: [number, number] };
  conditions?: PlatformConstraint[];
}

export type ComponentCategory =
  | "os" | "runtime" | "build" | "library" | "harness" | "utility" | "testing" | "service" | "capability" | "hardware" | "security" | "external";
export type ComponentLifecycle = "proposed" | "validated" | "certified" | "active" | "deprecated" | "retired";

/** §10.2 */
export interface EnvironmentComponent {
  apiVersion: typeof API_VERSION;
  kind: "EnvironmentComponent";
  metadata: { id: string; version: string; category: ComponentCategory; lifecycle: ComponentLifecycle; provenance: string; description?: string };
  spec: {
    harnessSettings?: HarnessSettings;
    provides: string[];
    /** concrete versions this component can materialize, newest last not required */
    versions: string[];
    defaultVersion?: string;
    requires: Requirement[];
    conflicts?: string[];
    platforms: string[];
    /** preference weight when several components provide the same capability (higher wins) */
    preference?: number;
    bindings: {
      docker?: { layer: "base" | "system" | "toolchain" | "harness" | "utility" | "testing"; image?: string; run?: string[]; env?: Record<string, string> };
      native?: { probe: string; versionRegex?: string; installerRef?: string };
      vm?: { provisionerRef: string };
      service?: ServiceRecipe;
    };
    verification: { probe: string; command?: string }[];
    security: { privileged: boolean; networkProfile: string; classification?: "standard" | "elevated" | "restricted" };
    lifecycle: { cacheable: boolean; immutable: boolean };
  };
}

export interface ResolvedNode {
  componentId: string;
  category: ComponentCategory;
  resolvedVersion: string;
  provides: string[];
  dependsOn: string[];
  /** why this component is present — provenance chain */
  reasons: { capability: string; constraint?: string; source: Requirement["source"]; classification?: FactClassification }[];
  optional: boolean;
  lifecycle: ComponentLifecycle;
}

export interface ResolutionConflict {
  capability: string;
  kind: "version" | "incompatible" | "platform" | "cycle" | "unprovided" | "unapproved-inferred";
  detail: string;
  constraints: { constraint?: string; source: Requirement["source"] }[];
  resolutionOptions: string[];
}

export interface DependencyGraph {
  platform: Platform;
  nodes: ResolvedNode[];
  edges: { from: string; to: string; capability: string }[];
  conflicts: ResolutionConflict[];
  pendingApprovals: Requirement[];
  warnings: string[];
}

export interface PolicyDecision {
  id: string;
  allowed: boolean;
  policyId: string;
  policyRevision: string;
  decisions: { rule: string; effect: "allow" | "deny" | "require-approval"; subject: string; reason: string }[];
  digest: string;
}

/** §13 */
export interface EnvironmentLock {
  schemaVersion: string;
  environmentDigest: string;
  compilerVersion: string;
  registryRevision: string;
  platform: { os: string; architecture: string };
  baseImageDigest?: string;
  components: { componentId: string; resolvedVersion: string; artifactDigest: string; recipeDigest: string; dependencies: string[] }[];
  applicationLockfileDigests: string[];
  verificationPlanRef: string;
  policyDecisionRef: string;
}

export type WorkloadProfileId =
  | "repository-analysis" | "standard-implementation" | "build-intensive" | "browser-testing" | "data-engineering" | "large-monorepo" | "gpu" | "apple-native";

/** §12 Environment IR */
export interface EnvironmentPlan {
  apiVersion: typeof API_VERSION;
  kind: "EnvironmentPlan";
  metadata: { id: string; revision: number; digest: string };
  source: { repository: string; commit: string; workPackage?: string };
  platform: Platform;
  base: { component: string; version: string };
  toolchains: { component: string; version: string }[];
  harness?: { component: string; version: string };
  capabilities: string[];
  utilities: { component: string; version: string }[];
  services: { component: string; version: string; isolation: "per-workspace" | "shared" }[];
  resources: { cpu: number; memoryGB: number; diskGB: number; gpu?: number; profile: WorkloadProfileId };
  security: { profile: "standard" | "dedicated" | "restricted"; network: "restricted" | "approved-registry" | "approved-model-endpoints" | "open" | "offline"; secrets: "brokered"; privileged: boolean };
  lifecycle: { mode: "ephemeral" | "persistent"; checkpoint: "enabled" | "disabled"; ttlMinutes: number };
  verification: string[];
}

export type RuntimeKind = "native" | "docker" | "vmss-docker" | "dedicated-vm" | "kubernetes" | "remote";

export interface ServiceRecipe {
  image: string;
  port: number;
  env?: Record<string, string>;
  healthcheck?: string;
  command?: string[];
  passwordEnv?: string;
  userEnv?: string;
  databaseEnv?: string;
}

export const SERVICE_RESERVATION = { cpu: 0.75, memoryGB: 0.75 } as const;

export function serviceEnvironmentPrefix(componentId: string) {
  return "DEVSTUDIO_" + componentId.split(".").at(-1)!.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

export interface RuntimeService extends ServiceRecipe {
  componentId: string;
}

/** The registry manifest, environment lock and Docker daemon image ID are distinct identities. */
export interface ManagedImage {
  builder: string;
  buildId: string;
  logRef: string;
  reference: string;
  platform: Platform;
  environmentDigest: string;
  recipeDigest: string;
  builtAt: string;
  durationMs: number;
}

export interface PhysicalRuntimePlan {
  managedImage?: ManagedImage;
  platform?: Platform;
  id: string;
  environmentDigest: string;
  runtime: RuntimeKind;
  runnerId: string;
  poolId: string;
  imageKey: string;
  dependencyCacheKey: string;
  cacheStatus: "hit" | "miss" | "not-applicable";
  reuseStrategy: "exact-image" | "repository-environment" | "component-composition" | "custom-discovery" | "native-toolchain";
  resources: EnvironmentPlan["resources"];
  candidates: { runnerId: string; runtime: RuntimeKind; eligible: boolean; score?: number; rejections: string[]; breakdown?: Record<string, number> }[];
  artifacts: { kind: "dockerfile" | "native-setup" | "kubernetes-job" | "service-topology" | "vm-provisioning"; name: string; content: string }[];
  serviceSpecs?: RuntimeService[];
  modelHosts?: string[];
  /**
   * model-broker: Studio's model proxy signs this run's model requests with the bound connection's key, so `modelHosts` are
   * the connection's hosts only. Set only for a local Docker run of a harness whose integrations take a provider base URL.
   */
  modelBroker?: { connectionId: string };
  estimatedProvisioningSeconds: number;
}

/**
 * A way to unblock a run whose only obstacle is the network profile. Always an explicit, recorded choice: the default
 * policy is never loosened silently. `plainText` is written for the person asked to consent.
 */
export interface NetworkRemedy { kind: "network"; network: string; runnerId: string; plainText: string }

export interface CompiledEnvironment {
  requirements: Requirement[];
  graph: DependencyGraph;
  policy: PolicyDecision;
  lock?: EnvironmentLock;
  logicalPlan?: EnvironmentPlan;
  physicalPlan?: PhysicalRuntimePlan;
  status: "compiled" | "blocked";
  blockedReasons: string[];
  remedy?: NetworkRemedy;
  compiledAt: string;
}

/** §16.1 */
export interface EnvironmentExpansionRequest {
  executionId: string;
  environmentRevision: number;
  operation: "environment.expand";
  requirement: { capability: string; preferredComponent?: string; versionConstraint?: string; reason: string; evidenceRef?: string };
}

// ───────────────────────── Runners & leases (§20–§22) ─────────────────────────
export interface ComponentRef { componentId: string; version: string }

/** §20.2 */
export interface RunnerRegistration {
  managedImages?: boolean;
  runnerId: string;
  poolId: string;
  platform: Platform;
  runtimes: RuntimeKind[];
  integrationProbes?: Partial<Record<HarnessIntegrationId, { ok: boolean; at: string; detail?: string; version?: string }>>;
  installedComponents: ComponentRef[];
  cachedImages: string[];
  capacity: { cpu: number; memoryGB: number; diskGB: number; gpu?: number; iosSimulators?: number };
  hardwareCapabilities: string[];
  securityProfiles: string[];
  networkProfiles: string[];
  status: "ready" | "busy" | "draining" | "offline";
  /** true when the runner is a declared pool member not backed by a live daemon (enterprise planning only) */
  declaredOnly?: boolean;
  executionUnavailable?: string;
  jobTransport?: "pull-v1";
  costPerHour?: number;
  provisioningSeconds?: number;
  lastHeartbeat?: string;
  reserved?: { cpu: number; memoryGB: number; iosSimulators?: number };
}

export interface ResourceBinding { kind: "service" | "port" | "device" | "browser"; name: string; endpoint: string; isolation: string }
export interface CredentialBinding { name: string; broker: string; scope: string; expiresAt: string; redacted: true }

/** §22 */
export interface EnvironmentLease {
  leaseId: string;
  executionId: string;
  fencingToken: number;
  environmentDigest: string;
  environmentRevision: number;
  runnerId: string;
  runtimeId: string;
  workspaceId: string;
  resourceBindings: ResourceBinding[];
  credentialBindings: CredentialBinding[];
  issuedAt: string;
  expiresAt: string;
  readinessEvidenceRef: string;
  status: "active" | "expired" | "released" | "superseded";
}

export interface ReadinessResult { blocking?: boolean; probe: string; ok: boolean; detail: string; durationMs: number; unsupported?: boolean }

// ───────────────────────── Runtime adapter (§19) ─────────────────────────
export interface RuntimeCapabilities { runtime: RuntimeKind; available: boolean; reason?: string; isolation: string[]; platform: Platform }
export interface RuntimeHandle {
  runtimeId: string;
  runtime: RuntimeKind;
  runnerId?: string;
  executionRuntime?: RuntimeKind;
  workdir?: string;
  /** `purpose: "check"` marks a step's own check; only such a command may carry a remote runner's opted-in secrets. */
  runCommand?: (command: string, timeoutMs?: number, opts?: { purpose?: "check" }) => Promise<{ code: number; stdout: string; stderr: string }>;
  workspacePath: string;
  readOnlySource?: boolean;
  enforcedReadOnlySource?: boolean;
  imageId?: string;
  serviceImageIds?: Record<string, string>;
  bindings?: ResourceBinding[];
  env: Record<string, string>;
  /** model-broker: where the harness sends model requests (the proxy's `/broker/<id>` route). Never carries the key. */
  modelBroker?: { connectionId: string; provider: ModelProvider; baseUrl: string };
}
/**
 * model-broker: a bound connection's route for the model proxy. It lives in memory only, from the model connection service to
 * the Docker runtime: the key reaches the proxy container through a mounted file, never the agent's container, events or logs.
 */
export interface ModelBrokerGrant { connectionId: string; provider: ModelProvider; origin: string; key: string }
export interface ProvisionOptions { executionId?: string; modelAccess?: boolean; readOnlySource?: boolean; imageId?: string; serviceImageIds?: Record<string, string>;
  /** model-broker: the bound connection's route, when the physical plan says Studio's proxy signs this run's requests */
  modelBroker?: ModelBrokerGrant }
export interface ExecutionPolicy { network: string; allowPaths: string[]; denyPaths: string[]; privileged: boolean; cpu: number; memoryGB: number }
export interface EnforcementReport { enforced: string[]; unsupported: string[]; boundary: string }
export interface HydrationBundle { contextBundle: AgentContextBundle; instructionFiles: Record<string, string> }
export interface HydrationResult { files: string[] }
export interface LaunchSpec { remoteHarness?: { harness: HarnessId; context: AgentContextBundle; launchDescriptor?: LaunchDescriptor }; command: string; args: string[]; env: Record<string, string>; cwd: string; stdin?: string; keepStdinOpen?: boolean }
export interface ProcessHandle { pid: number; runtimeId: string }
export interface RuntimeStatus { alive: boolean; detail: string }
export interface CheckpointRef { checkpointId: string; artifact: ArtifactRef }

export interface RuntimeAdapter {
  readonly kind: RuntimeKind;
  discover(): Promise<RuntimeCapabilities>;
  provision(plan: PhysicalRuntimePlan, workspacePath: string, options?: ProvisionOptions): Promise<RuntimeHandle>;
  enforce(runtime: RuntimeHandle, policy: ExecutionPolicy): Promise<EnforcementReport>;
  hydrate(runtime: RuntimeHandle, bundle: HydrationBundle): Promise<HydrationResult>;
  launch(runtime: RuntimeHandle, process: LaunchSpec, onLine: (stream: "stdout" | "stderr", line: string) => void, onExit: (code: number | null) => void): Promise<ProcessHandle>;
  writeInput?(runtime: RuntimeHandle, text: string | null): Promise<void>;
  inspect(runtime: RuntimeHandle): Promise<RuntimeStatus>;
  checkpoint(runtime: RuntimeHandle): Promise<CheckpointRef>;
  terminate(runtime: RuntimeHandle): Promise<void>;
  release(runtime: RuntimeHandle): Promise<void>;
}

// ───────────────────────── Harness adapter (§25) ─────────────────────────
export interface HarnessCapabilities {
  harness: HarnessId;
  available: boolean;
  version?: string;
  integration: { preferred: HarnessIntegrationId; active: HarnessIntegrationId | null; fallback: HarnessIntegrationId | null };
  surfaces: Record<"mcp" | "acp" | "skills" | "subagents", {
    declared: boolean; attached: boolean; probe?: { ok: boolean; at: string; detail?: string };
  }>;
  session: string;
  eventTransport: string;
  permissions: string;
  context: string;
  modelSelection: string;
  customTools: string;
  /**
   * `resume` means the provider continues its own session from a stored reference. It is false for every adapter that
   * restores work from the portable checkpoint instead, which is how the engine resumes today.
   */
  supports: Record<"steer" | "resume" | "approvals" | "cancel" | "structuredEvents" | "mcp", boolean>;
  /** Plain-language limits of the active integration that a capability flag cannot express. Shown in Governance. */
  limitations?: string[];
  unsupportedReason?: string;
  supportsUserReplies?: boolean;
}

export interface AgentContextBundle {
  workPackage: WorkPackage;
  repositorySnapshot: string;
  architectureRefs: string[];
  repositoryKnowledge?: RepositoryKnowledgeRef;
  contractRefs: string[];
  decisionRefs: string[];
  dependencyArtifactRefs: string[];
  dependencyInputs?: ExecutionAttempt["dependencyInputs"];
  /** Present when the workspace holds several repositories side by side. */
  workspaceLayout?: { dir: string; repository: string; access: "write" | "read" }[];
  codingStandards: string[];
  acceptanceCriteria: string[];
  allowedCapabilities: string[];
  executionPolicyRef: string;
  priorCheckpointRef?: string;
  steering?: string[];
  /** The brief as rendered on the control plane; see RenderedBrief. */
  renderedBrief?: RenderedBrief;
}

export interface PreflightResult { ok: boolean; checks: ReadinessResult[] }
export interface SessionHandle { sessionId: string; harness: HarnessId; pid?: number; providerSessionRef?: string; interactive?: boolean }
export interface SessionStatus {
  state: "running" | "completed" | "failed" | "cancelled" | "unknown";
  detail?: string;
  /** Present for reply-based reports, including an empty reply when the turn produced no report. */
  reportOutput?: string;
}
export type ApprovalDecision = "approve" | "deny";
export interface AgentQuestion {
  id: string;
  header: string;
  question: string;
  options: { label: string; description: string }[];
  allowOther: boolean;
}
export type AgentInteraction =
  | { id: string; kind: "question"; questions: AgentQuestion[] }
  | { id: string; kind: "approval"; tool: "command" | "file-change"; reason?: string; command?: string; paths?: string[];
      /** wave3-B4: when Studio refuses the request if nobody has answered it. Requests recorded before expiry existed have none and wait as before. */
      expiresAt?: string };
export type AgentInteractionResponse =
  | { kind: "question"; answers: Record<string, string> }
  | { kind: "approval"; decision: ApprovalDecision };
export interface HarnessExecutionRequest { execution: ExecutionRequest; context: AgentContextBundle; launch: LaunchSpec; runtime: RuntimeHandle }
export interface ResumeRequest { execution: ExecutionRequest; checkpoint: PortableCheckpoint; runtime: RuntimeHandle; context: AgentContextBundle }
export interface ExecutionArtifacts { diff: string; changedFiles: string[]; log: string[] }

export interface AgentEvent {
  /** An observed provider subagent, scoped to the current session. */
  child?: { id: string; label?: string; parentToolCallId?: string };
  type: "session.started" | "message" | "tool.started" | "tool.completed" | "approval.requested" | "interaction.requested" | "interaction.resolved" | "environment.expansion.requested" | "error" | "completed" | "raw";
  at: string;
  text?: string;
  tool?: string;
  data?: unknown;
}

export interface CodingHarnessAdapter {
  readonly id: HarnessId;
  discover(): Promise<HarnessCapabilities>;
  preflight(environment: EnvironmentLease, runtime: RuntimeHandle): Promise<PreflightResult>;
  prepare(context: AgentContextBundle, runtime: RuntimeHandle): Promise<LaunchSpec>;
  start(request: HarnessExecutionRequest, adapter: RuntimeAdapter): Promise<SessionHandle>;
  events(session: SessionHandle, cursor?: number): AsyncIterable<AgentEvent>;
  inspect(session: SessionHandle): Promise<SessionStatus>;
  respondToApproval(requestId: string, decision: ApprovalDecision): Promise<void>;
  steer(session: SessionHandle, instruction: string, interrupt?: boolean): Promise<void>;
  pendingInteractions?(session: SessionHandle): AgentInteraction[];
  respond?(session: SessionHandle, requestId: string, response: AgentInteractionResponse): Promise<void>;
  cancel(session: SessionHandle): Promise<void>;
  resume(request: ResumeRequest, adapter: RuntimeAdapter): Promise<SessionHandle>;
  collect(session: SessionHandle, runtime: RuntimeHandle): Promise<ExecutionArtifacts>;
}

// ───────────────────────── Execution (§26, §29) ─────────────────────────
export interface ExecutionRequest {
  readonly launchDescriptor?: LaunchDescriptor;
  executionId: string;
  initiativeId: string;
  workPackageRef: VersionedRef;
  agent: { role: string; harness: HarnessId; model?: string; skills: { id: string; version: string; digest: string }[] };
  source: { repositoryId: string; baselineCommit: string; snapshotRef: string };
  environment: { logicalPlanRef: string; environmentLockRef: string; physicalPlanRef: string };
  contextBundleRef: string;
  policyRef: string;
  budget: { timeoutMinutes: number; maxAttempts: number; maxModelCost?: number };
  checkpointRef?: string;
}

export type ExecutionState =
  | "Requested" | "Provisioning" | "Running" | "Checkpointing" | "Verifying" | "Succeeded" | "Failed" | "Interrupted" | "Cancelled";

/** Studio tools: curated reads, and (wave3-B2) requests that make a typed record and nothing more. */
export interface ToolDefinition {
  readonly id: "package.get_spec" | "contract.get_schema" | StudioRequestToolId | "contract.validate" | "ci.get_results"; // wave3-B2
  readonly mcpName: string;
  readonly description: string;
  readonly version: 1;
  readonly effect: "read" | "request"; // wave3-B2
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema: Readonly<Record<string, unknown>>;
  readonly schemaDigest: string;
}

export interface ToolManifest {
  readonly v: 1;
  readonly digest: string;
  readonly executionId: string;
  readonly planId: string;
  readonly approvedDigest?: string;
  readonly workPackageId: string;
  readonly integrationId: HarnessIntegrationId | null;
  readonly runtime: RuntimeKind | null;
  readonly tools: readonly ToolDefinition[];
  readonly packageIds: readonly string[];
  readonly contracts: readonly { id: string; digest: string; artifactRef: string }[];
  readonly blockedReasons: readonly string[];
}

/** Broker-issued facts only. Input arguments, tool output and channel credentials are excluded. */
export interface ToolInvocation {
  id: string;
  executionId: string;
  leaseId: string;
  tool: ToolDefinition["id"] | "unregistered";
  version?: number;
  schemaDigest?: string;
  manifestDigest: string;
  at: string;
  durationMs: number;
  outcome: "succeeded" | "denied" | "failed";
  reason?: string;
  inputBytes: number;
  outputBytes: number;
  // wave3-B2
  /** a request tool's idempotency key, as the agent sent it (a short token) */
  idempotencyKey?: string;
  /** a request tool's typed outcome and the record it made */
  request?: ToolRequestResult;
  /** the tool connection a connection-backed call read through, or was refused by */
  connectionId?: string;
}

export interface ExecutionAttempt {
  tools?: { manifestDigest: string; attached: { server: string; transport: "stdio"; relay?: "docker" | "runner"; probe: { ok: boolean; at: string; detail: string } }[];
    invocations: ToolInvocation[] };
  executionId: string;
  attempt: number;
  workPackageId: string;
  planId: string;
  initiativeId: string;
  harness: HarnessId;
  integration?: { id: HarnessIntegrationId; requested: HarnessIntegrationId | "auto"; reason: string; binaryVersion?: string;
    protocolVersion?: number; agentInfo?: { name: string; version?: string } };
  /** Latest advertised command list for each ACP session in this attempt, including child sessions. */
  availableCommands?: Record<string, { name: string; description: string; input?: { hint: string } }[]>;
  state: ExecutionState;
  idempotencyKey: string;
  environmentId?: string;
  leaseId?: string;
  workspaceId?: string;
  sessionId?: string;
  interactive?: boolean;
  pid?: number;
  startedAt: string;
  endedAt?: string;
  error?: string;
  /** Why the environment could not start, and the recorded choice that would unblock it, if there is one. */
  blocked?: { reasons: string[]; remedy?: NetworkRemedy };
  evidenceRef?: string;
  checkpointRef?: string;
  changeSetId?: string;
  reportRef?: string;
  sourceBaseline?: string;
  /** Set when the step ran in a shared workspace: what was laid out, so a retry rebuilds the identical tree. */
  workspaceMembers?: { repositoryId: string; name: string; dir: string; access: "write" | "read"; commit: string }[];
  dependencyInputs?: { package: string; condition: string; commit?: string; evidenceRef?: string; contract?: string; digest?: string;
    /** Set when the upstream package belongs to a different repository: what it changed there, which this checkout does not contain. */
    upstream?: { repository: string; title: string; changedFiles: string[]; package?: { name: string; version: string; registry: string } } }[];
  steering: string[];
  queuedSteering?: string[];
  // wave2-B3: the scope that chose this attempt's integration setting, and each steering choice with who made it
  integrationSetting?: { source: SettingScope | "profile"; sourceId?: string };
  steeringChoices?: SteeringChoice[];
  dispatchOptions?: { runnerId?: string; approvals?: string[]; network?: string; tier?: ComplexityLevel;
    /** the task-brief variant chosen in the Dispatch options (docs/prompt-plan.md §4.5), and the revision it named then */
    briefVariant?: string; briefRevision?: number };
  /**
   * The model tier this attempt ran on and what reached the harness. `escalated` marks an automatic retry one tier up after a
   * failed verification. `ignored` says why the harness ran on its own default instead (it takes no model or effort setting).
   */
  modelTier?: { tier: ComplexityLevel; model?: string; effort?: string; escalated?: boolean; ignored?: string;
    /** Which layer chose the model and effort (see ModelTierSource), and which runner or environment that was. */
    source?: ModelTierSource; sourceId?: string };
  /**
   * Where the attempt ran: its runner, the runtime it reached (`remote` for a runner daemon), the runner's pool and the
   * environment that matched. Delivery reads it to pick that environment's or runner's credentials; it holds no secret.
   */
  placement?: { runnerId: string; runtime: string; poolId?: string; environmentId?: string };
  /** Prompt template revisions the attempt used. A retry or resume reuses those of the attempt it continues. */
  promptRefs?: PromptRef[];
  /** The rendered task brief (TASK.md), as an artifact. */
  briefRef?: string;
  /** Bundled skills only: how each was resolved, staged, invoked and verified. Absent on attempts whose locks carry no bundle. */
  skillEvidence?: SkillEvidence[];
}

/** §29 portable checkpoint */
export interface PortableCheckpoint {
  checkpointId: string;
  executionId: string;
  workPackage: WorkPackage;
  sourceBaseline: string;
  currentDiff: string;
  environmentLockRef: string;
  completedRequirements: string[];
  remainingAcceptance: string[];
  testResults: string[];
  unresolvedErrors: string[];
  decisions: string[];
  createdAt: string;
}

export interface EnvironmentRecord {
  environmentId: string;
  revision: number;
  state: EnvironmentState;
  workPackageId?: string;
  executionId?: string;
  runtimeImageId?: string;
  runtimeId?: string;
  runtimeServiceImages?: Record<string, string>;
  compiled: CompiledEnvironment;
  readiness: ReadinessResult[];
  history: { at: string; from: EnvironmentState | null; to: EnvironmentState; note?: string }[];
  revisions: { revision: number; digest: string; reason: string; at: string }[];
}

export type EnvironmentState =
  | "Requested" | "Resolving" | "Compiled" | "Blocked" | "Provisioning" | "Hydrating" | "Verifying" | "Ready" | "Leased" | "Running"
  | "Checkpointing" | "Releasing" | "Released" | "Failed";

export interface ChangeSet {
  id: string; executionId: string; workPackageId: string; baseline: string; commit?: string; changedFiles: string[]; diffRef: string; createdAt: string;
  /** Set on the part of a shared-workspace change that belongs to one repository; `derivedFrom` is the whole change. */
  repositoryId?: string;
  derivedFrom?: string;
  /** directory of this repository in the shared workspace, and where its commit lives (see `splitComposite`) */
  memberDir?: string;
}

/** `level: "warn"` marks an advisory check: it passed, but a person should look (it never fails the result). */
export interface VerificationCheck { name: string; passed: boolean; detail: string; level?: "warn" }
export interface VerificationResult { passed: boolean; checks: VerificationCheck[] }
export interface ResourceUsage { wallSeconds: number; cpu: number; memoryGB: number }

/** §39 */
export interface ExecutionEvidence {
  managedImage?: ManagedImage;
  executionTarget?: ExecutionTarget;
  executionId: string;
  sourceBaseline: string;
  resultCommit?: string;
  workPackageRevision: number;
  contextDigest: string;
  environmentDigest: string;
  environmentLockRef: string;
  imageDigest?: string;
  serviceImageDigests?: Record<string, string>;
  harnessVersion: string;
  modelIdentifier?: string;
  policyDecisionRef: string;
  readinessEvidenceRef: string;
  changedFiles: string[];
  testResults: ArtifactRef[];
  workflowEvidence?: ArtifactRef;
  preview?: { path: string; artifact?: ArtifactRef; error?: string };
  buildResults: ArtifactRef[];
  securityResults: ArtifactRef[];
  scopeValidation: VerificationResult;
  acceptanceValidation: VerificationResult;
  resourceUsage: ResourceUsage;
  /** ACP context occupancy and inclusive cost are snapshots. The root's reported cost covers its entire tree. */
  acpUsage?: {
    sessions: { sessionId: string; parentSessionId?: string; used: number; size: number; cost?: { amount: number; currency: string } }[];
    totalCost?: { amount: number; currency: string };
  };
  eventLedgerRef: string;
  /** The task brief the agent received and the prompt revisions that produced it. */
  brief?: { ref: string; promptRefs: PromptRef[]; /** the task-brief variant chosen at dispatch */ variant?: string };
}

export interface IntegrationBatch {
  id: string;
  initiativeId: string;
  changeSetIds: string[];
  state: "queued" | "integrating" | "validated" | "conflict" | "failed" | "published" | "rolled-back";
  steps: { step: "collect" | "verify" | "reconcile" | "integrate" | "validate" | "review" | "publish" | "deliver"; ok: boolean; detail: string; at: string }[];
  integrationBranch?: string;
  acceptedHead?: string;
  candidatePath?: string;
  pendingDelivery?: DeliveryRecord;
  deliveryStrategy?: Exclude<DeliveryRecord["strategy"], "findings-report">;
  validatedHead?: string;
  repositoryId?: string;
  destinationRepositoryId?: string;
  destinationBranch?: string;
  /** integration-branch HEAD before this batch was applied (review range start; stable across retries) */
  baseHead?: string;
  /** Set when this batch is delivered together with batches in other repositories (all-or-nothing). */
  groupId?: string;
  createdAt: string;
}

/** Several repositories delivered as one unit: either every batch is published, or everything published is undone. */
export interface DeliveryGroup {
  id: string;
  initiativeId: string;
  batchIds: string[];
  state: "preparing" | "publishing" | "published" | "rolled-back" | "failed" | "partial";
  /** One plain sentence: the repository that failed and why, or what could not be undone. */
  detail: string;
  strategy?: Exclude<DeliveryRecord["strategy"], "findings-report">;
  /** Batches already published, in publication order (rollback undoes them in reverse). */
  published?: string[];
  /** Set once a publication failed and the group is undoing what it published (survives a restart). */
  rollingBack?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PersonalGitHubBinding { host: "github.com"; account: string; accountId: number; repositoryId: number }

export interface DeliveryRecord {
  id: string;
  batchId?: string;
  executionId?: string;
  strategy: "local-commit" | "patch-bundle" | "pull-request" | "findings-report";
  pullRequest?: { owner: string; repository: string; base: string; number?: number; url?: string } & PullRequestRouting;
  outcome: "created" | "failed" | "not-configured" | "rolled-back";
  ref?: string;
  artifact?: ArtifactRef;
  detail: string;
  destinationPath?: string;
  /** What the destination held before publication, so a failed group delivery can restore it. */
  undo?: { previousRef?: string; createdFile?: boolean; createdPullRequest?: boolean };
  /** A package published to a registry with this delivery. `ready` means checked and waiting; `unpublished` means taken back down. */
  package?: { name: string; version: string; registry: string; tag?: string; tokenEnv?: string; state: "ready" | "publishing" | "published" | "unpublished";
    /** Whose credential publishes it (the steps' environment and runner), kept so the undo uses the same one. Never a value. */
    credentialScope?: { environmentId?: string; runnerId?: string } };
  idempotencyKey: string;
  createdAt: string;
}

// ───────────────────────── GitHub App connection (wave1-B5, docs/github-integration-plan.md §3) ─────────────────────────

/**
 * How a pull-request delivery reaches GitHub. `app` deliveries go through a bound repository with short-lived installation
 * credentials. Anything else, including every record written before the App existed, is "Legacy token delivery" with the
 * controller-wide DEVSTUDIO_GITHUB_TOKEN. Never a credential.
 */
export interface PullRequestRouting {
  /** Which credential carries the delivery: the GitHub App binding, the selected personal GitHub CLI account, or the server token. */
  via?: "app" | "personal-github" | "legacy-token";
  /** The personal GitHub account and repository IDs the delivery was validated with (personal-github only). */
  personalGitHub?: PersonalGitHubBinding;
  /** The RepositoryBinding the target was resolved from (app only). Delivery re-checks it before every write. */
  bindingId?: string;
  /** GitHub's numeric repository ID: the identity. Owner and name are display and routing fields that can change. */
  githubRepositoryId?: number;
  /** GitHub's node ID of the pull request, once one exists (app only). */
  nodeId?: string;
  /** The Studio workspace of the task the target was resolved for (app only). Every write re-checks the binding against it. */
  studioWorkspaceId?: string;
}

/** A GitHub permission level as GitHub names it; `write` includes `read`. */
export type GitHubPermissionLevel = "read" | "write" | "admin";
export type GitHubPermissions = Record<string, GitHubPermissionLevel>;

/**
 * One GitHub App registration that Dev Studio acts as. The App's private key and webhook secret live in the encrypted secret
 * store (`github-app-private-key`, `github-webhook-secret`, scope `connection:<id>`). This record holds no secret.
 */
export interface GitHubAppConnection {
  id: string;
  /** GitHub host, `github.com` first. GitHub Enterprise Server needs its own qualification. */
  host: string;
  /** REST base for this host (`https://api.github.com` for github.com). */
  apiBase: string;
  appId: number;
  slug: string;
  /** The organization (or user) an installation must belong to before Studio accepts it (first-rollout binding rule). */
  expectedOwner?: string;
  /** Bumped each time the private key is replaced. Part of the credential cache key, so an old key's tokens are never reused. */
  keyGeneration: number;
  state: "active" | "revoked";
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  revokedAt?: string;
  revokedBy?: string;
}

/** An installation of a connected App, as GitHub last reported it. */
export interface GitHubInstallationRecord {
  /** `${connectionId}:${installationId}` */
  id: string;
  connectionId: string;
  installationId: number;
  account: { login: string; id?: number; type?: string };
  repositorySelection?: "all" | "selected";
  /** What the installation was granted, exactly as GitHub reported it. */
  permissions: GitHubPermissions;
  /** Required permissions the grant lacks, as `name:level` (empty when healthy). */
  missingPermissions: string[];
  /** Repositories the installation may reach, from GitHub's own list. */
  repositories: { id: number; owner: string; name: string; private?: boolean; defaultBranch?: string }[];
  state: "active" | "suspended" | "removed";
  /** One plain sentence when the installation is not usable. */
  detail?: string;
  verifiedAt: string;
  suspendedAt?: string;
  removedAt?: string;
}

/**
 * A GitHub repository bound into a Studio workspace: by host, App registration, installation, numeric repository ID and
 * workspace. Owner and name follow renames. Delivery and source fetches for the Studio repository go through this binding only.
 */
export interface RepositoryBinding {
  id: string;
  /** The StudioWorkspace the repository is bound into. */
  studioWorkspaceId: string;
  /** The Studio Repository (a managed clone in the data directory). */
  repositoryId: string;
  connectionId: string;
  installationId: number;
  host: string;
  githubRepositoryId: number;
  owner: string;
  name: string;
  defaultBranch: string;
  state: "bound" | "unavailable" | "revoked";
  /** Why the binding cannot be used: removed from the installation, installation suspended, connection revoked. */
  reason?: string;
  boundAt: string;
  boundBy: string;
  updatedAt: string;
  /** The commit the managed clone was last fetched to, and from which branch. */
  fetched?: { branch: string; commit: string; at: string };
}

/**
 * The outbound write journal. Each external GitHub write is recorded under its idempotency key BEFORE it runs, and its outcome
 * after. After a crash an `intended` entry is reconciled against GitHub (the remote ref, the open pull requests) before anything
 * is written again. `blocked` means GitHub no longer looks like what Studio left there, so Studio stopped and says why.
 */
export interface GitHubOperation {
  key: string;
  kind: "push" | "pull-request.create" | "pull-request.close" | "ref.delete" | "ref.restore";
  bindingId: string;
  githubRepositoryId: number;
  branch: string;
  head: string;
  expected?: string;
  state: "intended" | "succeeded" | "blocked" | "failed";
  outcome?: { number?: number; url?: string; nodeId?: string; created?: boolean };
  detail?: string;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

// wave2-B1 ───────── GitHub CI and review visibility (docs/github-integration-plan.md §4 "Observe CI", Phase 3) ─────────

/** The GitHub webhook events Studio accepts; anything else is answered and dropped without being stored. */
export const GITHUB_WEBHOOK_EVENTS = ["check_run", "check_suite", "status", "workflow_run", "pull_request", "pull_request_review",
  "installation", "installation_repositories", "installation_target"] as const;
export type GitHubWebhookEvent = typeof GITHUB_WEBHOOK_EVENTS[number];

/**
 * One check result for one exact head, normalized from a webhook or a poll (both produce the same shape, so both reach the same
 * state). `key` names one producer's run or context: a check run by its ID, a commit status by its context, a workflow run by
 * workflow and run. Free text (`excerpt`) is bounded and redacted before it is stored.
 */
export interface GitHubCheckEntry {
  key: string;
  kind: "check-run" | "check-suite" | "status" | "workflow-run";
  name: string;
  /** Who reported it: the check's App slug (`github-actions`, …), or `status` for commit statuses. */
  producer?: string;
  /** missing, cancelled, skipped, failed and awaiting approval are distinct (plan §4) */
  state: "queued" | "running" | "waiting" | "passed" | "failed" | "cancelled" | "skipped" | "neutral" | "timed-out" | "action-required" | "stale";
  /** GitHub's own numbers: the check run or workflow run ID, the run number and attempt. */
  id?: number;
  runNumber?: number;
  attempt?: number;
  /** A check run's check suite: GitHub Actions names a job's check run after the job alone, so two workflows' `build` jobs
   *  differ only by suite (each workflow run is one suite; a re-run keeps it). */
  suiteId?: number;
  /** When the described thing last changed, from GitHub's payload (orders observations, whatever order they arrive in). */
  describedAt: string;
  url?: string;
  /** A short, redacted excerpt: the check's own summary, or the failing lines of a job log. */
  excerpt?: string;
  /** Set once Studio has read this failed job's log for an excerpt (so it is read once). */
  logChecked?: boolean;
}

export interface GitHubReviewEntry { id: number; reviewer: string; state: "approved" | "changes-requested" | "commented" | "dismissed" | "pending"; submittedAt: string; url?: string }

/** CI and review state for one repository at one exact head commit. A run for another head never changes this record. */
export interface GitHubCiRecord {
  /** `${host}:${githubRepositoryId}:${headSha}` */
  id: string;
  host: string;
  githubRepositoryId: number;
  headSha: string;
  checks: Record<string, GitHubCheckEntry>;
  /** Reviews submitted while this commit was the pull request's head. */
  reviews: Record<string, GitHubReviewEntry>;
  /** How Studio learned it: the last webhook and the last poll that described this head. */
  seen: { webhookAt?: string; pollAt?: string };
  /** The last finished CI result Studio recorded as an event for this head (so each result is recorded once). */
  reported?: "passing" | "failing";
  updatedAt: string;
}

/** A pull request Studio tracks, as GitHub last described it (by `updated_at`, not by arrival). */
export interface GitHubPullRequestRecord {
  /** `${host}:${githubRepositoryId}:${number}` */
  id: string;
  host: string;
  githubRepositoryId: number;
  number: number;
  headSha: string;
  headRef?: string;
  baseRef?: string;
  state: "open" | "closed" | "merged";
  draft?: boolean;
  /** GitHub's `updated_at` of the description this record holds. */
  describedAt: string;
  /** Every head this pull request has had, oldest first, with when Studio saw it. */
  heads: { sha: string; at: string }[];
  /** What the base branch's rules require, when GitHub reports it (Metadata read on the rules endpoint). */
  requiredChecks?: string[];
  /** wave3-B1: GitHub's own view of whether it can merge, as Studio last read it (refreshed at each merge request). */
  mergeability?: GitHubMergeability;
}

// wave3-B1 ───────── Governed merge and queue (docs/github-integration-plan.md §5 "Merge policy", Phase 5) ─────────

export type GitHubMergeMethod = "merge" | "squash" | "rebase";
/** `queue` when the base branch's rules require a merge queue; `direct` otherwise. */
export type GitHubMergeMode = "direct" | "queue";

/** One thing GitHub requires before a merge, met or outstanding, in plain words. Studio verification and harness output never count. */
export interface GitHubMergeRequirement {
  key: string;
  kind: "open" | "ready-for-review" | "mergeable" | "check" | "review" | "rule" | "permission";
  label: string;
  met: boolean;
  detail?: string;
}

/**
 * Whether a pull request can merge, read from GitHub (the pull request, the base branch, its rules, the checks and reviews on the
 * exact head) at the moment Studio was asked. `policyRevision` digests the rules, mode and methods, so a rule change is a change.
 */
export interface GitHubMergeability {
  pullRequestNodeId: string;
  headSha: string;
  baseBranch: string;
  /** the base branch's tip when Studio read it */
  baseSha: string;
  /** GitHub's `mergeable` (null while GitHub is still working it out) and `mergeable_state` */
  mergeable: boolean | null;
  mergeableState: string;
  mode: GitHubMergeMode;
  /** the methods the rules and the repository allow; in queue mode, the queue's one method */
  methods: GitHubMergeMethod[];
  requirements: GitHubMergeRequirement[];
  /** every requirement is met */
  ready: boolean;
  policyRevision: string;
  checkedAt: string;
  /** what changed since the read before this one (the head, the base, the rules), in plain words */
  changed?: string[];
}

/**
 * An approver's authorization of one merge, bound to what they saw. At submission Studio reads GitHub again; any difference
 * makes it `stale` and a fresh authorization is needed. It is used at most once.
 */
export interface GitHubMergeAuthorization {
  id: string;
  actor: string;
  role?: string;
  initiativeId: string;
  deliveryId: string;
  githubRepositoryId: number;
  pullRequestNodeId: string;
  pullRequestNumber: number;
  headSha: string;
  baseBranch: string;
  baseSha: string;
  method: GitHubMergeMethod;
  mode: GitHubMergeMode;
  policyRevision: string;
  authorizedAt: string;
  state: "authorized" | "used" | "stale" | "refused";
  /** why it was not used: what changed on GitHub, or what is still outstanding */
  reasons?: string[];
}

/**
 * The merge write journal: recorded under its key before GitHub is asked, settled from GitHub's answer, and, when the answer was
 * lost, reconciled by reading GitHub (never by asking again). `requested` is sent with no confirmed outcome; `queued`, `rejected`
 * and `merged` are GitHub's. A ready-for-review operation ends `done` or `rejected`.
 */
export interface GitHubMergeOperation {
  key: string;
  kind: "merge" | "ready-for-review";
  initiativeId: string;
  deliveryId: string;
  bindingId: string;
  githubRepositoryId: number;
  pullRequestNumber: number;
  pullRequestNodeId: string;
  headSha: string;
  baseBranch: string;
  baseSha?: string;
  method?: GitHubMergeMethod;
  mode?: GitHubMergeMode;
  authorizationId?: string;
  actor: string;
  state: "requested" | "queued" | "rejected" | "merged" | "done";
  /** GitHub's merge commit, once GitHub confirms the merge */
  mergeCommitSha?: string;
  /** the merge queue entry and its merge-group commit, as GitHub last reported them */
  queue?: { entryId?: string; state?: string; position?: number; mergeGroupSha?: string };
  detail?: string;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * The signed webhook inbox. A delivery is stored under GitHub's delivery ID before it is processed, so a replay is a no-op.
 * Only normalized, redacted facts are kept: never the raw payload.
 */
export interface GitHubWebhookDelivery {
  deliveryId: string;
  connectionId: string;
  event: GitHubWebhookEvent;
  action?: string;
  installationId?: number;
  githubRepositoryId?: number;
  /** sha256 of the raw body: a replay with a different body is noted, never applied */
  bodyDigest: string;
  receivedAt: string;
  /** When what it describes happened, from the payload; the worker applies entries in this order. */
  describedAt: string;
  state: "received" | "processed" | "ignored" | "failed";
  detail?: string;
  processedAt?: string;
  /** Times GitHub sent this delivery ID again after it was stored. */
  replays?: number;
  /** The normalized facts the worker applies (checks, a pull request, reviews, an installation change). */
  facts: GitHubWebhookFacts;
}

export interface GitHubWebhookFacts {
  host?: string;
  headSha?: string;
  checks?: GitHubCheckEntry[];
  pullRequest?: Omit<GitHubPullRequestRecord, "id" | "heads" | "requiredChecks">;
  review?: GitHubReviewEntry & { headSha: string; pullRequest: number };
  /** the branches the event names for its head (a check suite's or run's head branch, a status's branches) */
  branches?: string[];
  /** the numbers of the pull requests a check or workflow run names (GitHub lists them on the run) */
  pullRequests?: number[];
  /** an installation change: what happened, for the installation the delivery names */
  installation?: { change: string; repositoriesAdded?: number; repositoriesRemoved?: number };
}
// wave2-B1 end

// ───────────────────────── Events (§37) ─────────────────────────
export interface EngineeringEvent {
  eventId: string;
  eventType: string;
  timestamp: string;
  initiativeId: string;
  workPackageId?: string;
  executionId?: string;
  environmentId?: string;
  runnerId?: string;
  correlationId: string;
  causationId?: string;
  sequence?: number;
  actor: { type: "human" | "agent" | "system"; identity: string; harness?: string };
  artifactRefs: string[];
  payload: unknown;
}

export const EVENT_CATALOG = [
  "repository.registered", "repository.snapshot.created", "repository.dependencies.discovered",
  "repository.knowledge.compiled",
  "plan.created", "plan.revised", "plan.approved", "contract.approved",
  "environment.requirements.extracted", "environment.compiled", "environment.resolved", "environment.image.cache_hit",
  "environment.image.built", "environment.provisioned", "environment.hydrated", "environment.verified",
  "environment.lease.acquired", "environment.expansion.requested", "environment.revised", "environment.released",
  "policy.network.consent", "runner.registered", "runner.heartbeat", "runner.draining", "runner.offline", "runner.lost",
  "agent.execution.started", "agent.tool.started", "agent.tool.completed", "agent.approval.requested", "agent.user_input.requested", "agent.interaction.resolved", "agent.interaction.responded",
  "agent.execution.interrupted", "agent.checkpoint.created", "agent.execution.completed",
  "verification.completed", "change.scope.violation", "integration.conflict.detected", "integration.completed",
  "delivery.pr.created", "delivery.ci.completed", "delivery.merged",
  // implementation extensions (documented in README §Event catalog)
  "agent.message", "agent.steering.submitted", "environment.expansion.denied", "environment.expansion.failed",
  "control-plane.operation", "prompt.revision.saved", "prompt.activated", "prompt.variant.named", "prompt.trial.ran", "prompt.seed.exported",
  "delivery.local_commit.created", "delivery.patch.created", "delivery.findings.created",
  "delivery.group.published", "delivery.group.rolled_back", "delivery.group.failed",
  "project.created", "project.updated", "project.deleted", "settings.scope.updated",
] as const;

// ───────── Model connections and execution profiles (wave2-B2; docs/runtime-expansion-plan.md Phase 2) ─────────
export const MODEL_PROVIDERS = ["anthropic", "openai"] as const;
export type ModelProvider = typeof MODEL_PROVIDERS[number];
/**
 * A model provider account that runs in a Studio workspace can be bound to. It holds no secret: the key lives in the secret
 * store under this connection's ID (`model-provider-key`), and only whether it is set is ever shown.
 */
export interface ModelConnection {
  id: string;
  studioWorkspaceId: string;
  name: string;
  provider: ModelProvider;
  /** an https address to use instead of the provider's public API, such as a company gateway */
  baseUrl?: string;
  /** the hosts a run bound to this connection may reach through the Docker model proxy */
  hosts: string[];
  state: "active" | "revoked";
  /** the last probe: when, whether the provider accepted the key, and the models it listed */
  probe?: { at: string; ok: boolean; models: string[]; detail: string };
  revision: number;
  createdAt: string;
  createdBy: string;
  updatedAt?: string;
  updatedBy?: string;
  revokedAt?: string;
  revokedBy?: string;
}
/** A named way to run work: the harness, which of its integrations, the model connection and the tier table. */
export interface ExecutionProfile {
  id: string;
  studioWorkspaceId: string;
  name: string;
  harness: HarnessId;
  integration: "auto" | HarnessIntegrationId;
  /** absent: the harness uses the credential configured on its runner, as before profiles */
  connectionId?: string;
  /** a tier table layer for this profile's harness, over the task's scoped table */
  modelTiers?: ModelTierTable;
  revision: number;
  createdAt: string;
  createdBy: string;
  updatedAt?: string;
  updatedBy?: string;
}
/** What a plan pins of its execution profile: the route its steps run on, whatever later edits change. */
export interface PlanExecutionProfile {
  id: string;
  revision: number;
  name: string;
  harness: HarnessId;
  integration: "auto" | HarnessIntegrationId;
  connectionId?: string;
  modelTiers?: ModelTierTable;
  /** where the profile choice came from: the task, a repository, the project, the workspace or the installation */
  source: SettingScope;
}

// ───────── wave3-B2: request tools and tool connections (docs/workchunk-w3b-merge-requests-planning.md "B2") ─────────
export type StudioRequestToolId = "package.report_blocker" | "environment.request_expansion" | "decision.record" | "feedback.submit";
/** `duplicate`: this attempt already sent this tool and idempotency key; the first outcome is in `firstOutcome`. */
export type ToolRequestOutcome = "accepted" | "pending" | "refused" | "duplicate";
export type ToolRequestKind = "blocker" | "expansion" | "decision" | "feedback";
/** What a request tool returns, and what its invocation records. */
export interface ToolRequestResult {
  requestId: string;
  kind: ToolRequestKind;
  outcome: ToolRequestOutcome;
  firstOutcome?: Exclude<ToolRequestOutcome, "duplicate">;
  reason?: string;
}
/**
 * The record a request tool makes, journaled before it is handled. There is one per attempt, tool and idempotency key, so a
 * repeated call returns this record. Text from the agent is redacted and bounded before it is stored.
 */
export interface ToolRequestRecord {
  id: string;
  kind: ToolRequestKind;
  tool: StudioRequestToolId;
  executionId: string;
  idempotencyKey: string;
  initiativeId: string;
  planId: string;
  workPackageId: string;
  /** journaled: written, not yet handled; handled: its outcome is known; reconciled: an unknown outcome settled without sending it again */
  journal: "journaled" | "handled" | "reconciled";
  outcome?: Exclude<ToolRequestOutcome, "duplicate">;
  reason?: string;
  summary: string;
  detail?: string;
  at: string;
  updatedAt?: string;
  /** where a person opens it: the attempt in Run */
  link: string;
  expansion?: { capability: string; resolution?: "applied" | "plan-change" | "denied"; environmentRevision?: number;
    steps?: { step: string; ok: boolean; detail: string }[] };
  /** an agent's decision is a proposal for a person, never an approval */
  decision?: { choice: string; alternatives: string[]; status: "proposed" };
  feedback?: { category: "brief" | "tools" | "environment" | "other" };
}
/**
 * A managed connection a Studio tool reads through. An admin approves its origin, resources and tools for one Studio
 * workspace; a project uses it only by naming its ID (`Project.toolConnectionIds`). It holds no secret: the GitHub App's key
 * stays with the App connection it reads through.
 */
export interface ToolConnection {
  id: string;
  studioWorkspaceId: string;
  name: string;
  provider: "github-app";
  /** the managed source it reads through: a GitHub App connection's ID */
  sourceId: string;
  /** taken from the source, never typed: https://<GitHub host> */
  origin: string;
  /** the only resources it may read: repository binding IDs in its workspace */
  resourceIds: string[];
  /** the tools it backs, each with the schema digest an admin approved (any other digest is schema drift) */
  tools: { id: ToolDefinition["id"]; schemaDigest: string }[];
  /** suspended: the last refresh found the App disconnected or an installation suspended or removed */
  state: "active" | "suspended" | "revoked";
  probe?: { at: string; ok: boolean; detail: string };
  revision: number;
  createdAt: string;
  createdBy: string;
  updatedAt?: string;
  updatedBy?: string;
  revokedAt?: string;
  revokedBy?: string;
}
// wave3-B2 end
