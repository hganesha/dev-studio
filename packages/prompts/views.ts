import type { AgentContextBundle, Initiative, ResourceBinding } from "../contracts/index.ts";
import { serviceEnvironmentPrefix } from "../contracts/index.ts";
import { describeCriterion } from "../verification-engine/verify.ts";
import { PROPOSABLE_CRITERIA } from "../planning-engine/plan-validation.ts";
import type { PromptParams } from "./registry.ts";

/**
 * View builders: code computes every value a template shows (truncated listings, flags, criterion text, file names), and
 * the template only lays the text out (docs/prompt-plan.md §3.1).
 *
 * Conventions, so templates stay predictable:
 * - An optional block is an object or null: `{{#publish}}…{{/publish}}` renders only when there is something to say.
 * - Every key a template may look up is set, to null when absent, so a lookup never falls through to an outer section's
 *   value of the same name (Mustache looks names up through every enclosing section).
 */

// ───────── planning.decompose ─────────

export interface PromptRepository { name: string; /** directory in a multi-repository checkout, from `exportNames` */ directory?: string; paths: string[]; verifyCommand?: string }
export interface PlanningInput {
  initiative: Pick<Initiative, "title" | "objective">;
  /** the only repository's file paths; ignored when `repositories` is given */
  paths?: string[];
  workflow: string;
  verifyCommand?: string;
  maxPackages: number;
  repositories?: PromptRepository[];
}
export interface PlanningView {
  title: string; objective: string; workflow: string;
  /** several repositories in one checkout */
  many: boolean;
  /** the one repository's check; null with several repositories, where each has its own */
  verifyCommand: string | null;
  repositories: { name: string; directory: string; verifyCommand: string | null; total: number; shown: number; truncated: boolean; paths: string[] }[];
  maxPackages: number;
  /** acceptance criteria a proposal may name, comma separated; the validator accepts exactly these */
  acceptanceNames: string;
}

export function planningView(i: PlanningInput, params: PromptParams): PlanningView {
  const many = (i.repositories?.length ?? 0) > 1;
  const limit = Number(many ? params.pathLimitMulti : params.pathLimitSingle);
  const repositories = i.repositories ?? [{ name: "", paths: i.paths ?? [], verifyCommand: i.verifyCommand }];
  return {
    title: i.initiative.title, objective: i.initiative.objective, workflow: i.workflow, many,
    verifyCommand: !many && i.verifyCommand ? i.verifyCommand : null,
    repositories: repositories.map(repo => {
      const paths = repo.paths.slice(0, limit);
      return { name: repo.name, directory: repo.directory ?? repo.name, verifyCommand: repo.verifyCommand || null,
        total: repo.paths.length, shown: paths.length, truncated: repo.paths.length > paths.length, paths };
    }),
    maxPackages: i.maxPackages,
    acceptanceNames: PROPOSABLE_CRITERIA.join(", "),
  };
}

// ───────── planning.package-objective ─────────

export interface PackageObjectiveView { objective: string; request: string }
export const packageObjectiveView = (i: { objective: string; request: string }): PackageObjectiveView => ({ objective: i.objective, request: i.request });

// ───────── dispatch.task-brief ─────────

type DependencyInput = NonNullable<AgentContextBundle["dependencyInputs"]>[number];
export interface TaskBriefView {
  id: string; revision: number; title: string; objective: string;
  sources: { branch: string | null; folder: string | null }[];
  workspaceLayout: { items: { dir: string; repository: string; writable: boolean }[] } | null;
  publish: { registry: string } | null;
  writableGlobs: string[]; protectedGlobs: string[];
  procedures: { items: { id: string; version: string; digest: string; steps: { number: number; text: string }[] }[] } | null;
  dependencyInputs: {
    items: { package: string; condition: string; commit: string | null; contract: string | null; digest: string | null; evidenceFile: string | null }[];
    upstream: { items: { package: string; repository: string; title: string; changedFiles: string | null;
      published: { name: string; version: string; registry: string } | null }[] } | null;
  } | null;
  codingStandards: { items: string[] } | null;
  repositoryKnowledge: boolean;
  /** "<name> — <meaning>" for each criterion */
  acceptanceCriteria: string[];
  /** fix workflow with a regression probe */
  regression: { probe: string; expectedFailure: string | null; testFiles: string | null } | null;
  /** the approved checks as JSON, for workflows whose verifier reads them */
  verifierInputs: string | null;
  audit: boolean;
  report: boolean;
  /** report goes in the final reply rather than .devstudio/findings.json */
  replyDelivery: boolean;
  verifyCommand: string | null;
  preview: { path: string; build: string | null } | null;
  steering: { items: string[] } | null;
  priorCheckpointRef: string | null;
  /** dispatch.retry-note, rendered, when the attempt follows a failure on scope or acceptance */
  retryNote: string | null;
}

/** Workflows whose checks the brief does not list as verifier inputs: their checks are covered by sections of their own. */
const CHECKS_SHOWN_ELSEWHERE = ["fix", "review", "feature", "bootstrap"];

export function taskBriefView(ctx: AgentContextBundle, opts: { reportDelivery: "file" | "reply"; retryNote?: string | null }): TaskBriefView {
  const wp = ctx.workPackage.spec;
  const upstream = (ctx.dependencyInputs ?? []).filter((input): input is DependencyInput & { upstream: NonNullable<DependencyInput["upstream"]> } => !!input.upstream);
  return {
    id: ctx.workPackage.metadata.id, revision: ctx.workPackage.metadata.revision, title: wp.title, objective: wp.objective,
    sources: wp.repositories.map(source => ({ branch: source.branch || null, folder: source.folder || null })),
    workspaceLayout: ctx.workspaceLayout?.length ? { items: ctx.workspaceLayout.map(item => ({ dir: item.dir, repository: item.repository, writable: item.access === "write" })) } : null,
    publish: wp.publish ? { registry: wp.publish.registry } : null,
    writableGlobs: wp.scope.writable, protectedGlobs: wp.scope.protected,
    procedures: wp.skillLock?.length ? { items: wp.skillLock.map(skill => ({ id: skill.id, version: skill.version, digest: skill.digest,
      steps: skill.procedure.map((text, i) => ({ number: i + 1, text })) })) } : null,
    dependencyInputs: ctx.dependencyInputs?.length ? {
      items: ctx.dependencyInputs.map(input => ({ package: input.package, condition: input.condition, commit: input.commit || null,
        contract: input.contract || null, digest: input.digest ?? null,
        evidenceFile: input.evidenceRef ? `dependency-${input.evidenceRef.split("/").at(-1)}.json` : null })),
      upstream: upstream.length ? { items: upstream.map(input => ({ package: input.package, repository: input.upstream.repository, title: input.upstream.title,
        changedFiles: input.upstream.changedFiles.length ? input.upstream.changedFiles.join(", ") : null,
        published: input.upstream.package ? { ...input.upstream.package } : null })) } : null,
    } : null,
    codingStandards: ctx.codingStandards.length ? { items: ctx.codingStandards } : null,
    repositoryKnowledge: !!ctx.repositoryKnowledge,
    acceptanceCriteria: ctx.acceptanceCriteria.map(describeCriterion),
    regression: wp.workflow === "fix" && wp.checks?.probe ? { probe: wp.checks.probe, expectedFailure: wp.checks.expectedFailure ?? null,
      testFiles: wp.checks.testFiles?.join(", ") || null } : null,
    verifierInputs: wp.checks && !CHECKS_SHOWN_ELSEWHERE.includes(wp.workflow ?? "") ? JSON.stringify(wp.checks, null, 2) : null,
    audit: wp.workflow === "audit",
    report: wp.output === "report",
    replyDelivery: opts.reportDelivery === "reply",
    verifyCommand: wp.verifyCommand || null,
    preview: wp.checks?.preview ? { path: wp.checks.preview.path, build: wp.checks.preview.build || null } : null,
    steering: ctx.steering?.length ? { items: ctx.steering } : null,
    priorCheckpointRef: ctx.priorCheckpointRef || null,
    retryNote: opts.retryNote || null,
  };
}

// ───────── harness and TASK.md wrappers ─────────

export interface LaunchWrapperView { brief: string }
export const launchWrapperView = (brief: string): LaunchWrapperView => ({ brief });

export interface CodexReportView { prompt: string }
export const codexReportView = (prompt: string): CodexReportView => ({ prompt });

export interface ServicesNoteView { services: { items: { name: string; endpoint: string; prefix: string }[] } | null }
export const servicesNoteView = (bindings: ResourceBinding[] = []): ServicesNoteView => ({
  services: bindings.length ? { items: bindings.map(b => ({ name: b.name, endpoint: b.endpoint, prefix: serviceEnvironmentPrefix(b.name) })) } : null,
});

// ───────── dispatch.retry-note ─────────

/** What the platform recorded about the attempt a retry follows. */
export interface RetryNoteInput {
  attempt: number;
  kind: "scope" | "implementation";
  rationale: string;
  /** changed files outside the writable scope, with why */
  outsideScope?: string[];
  /** acceptance checks that failed, with their detail */
  failedChecks?: string[];
}
export interface RetryNoteView {
  attempt: number; rationale: string;
  scope: boolean; implementation: boolean;
  outsideScope: { items: string[] } | null;
  failedChecks: { items: string[] } | null;
}
const RETRY_LIST_LIMIT = 20;
export const retryNoteView = (i: RetryNoteInput): RetryNoteView => ({
  attempt: i.attempt, rationale: i.rationale.replace(/[.\s]+$/, ""),
  scope: i.kind === "scope", implementation: i.kind === "implementation",
  outsideScope: i.outsideScope?.length ? { items: i.outsideScope.slice(0, RETRY_LIST_LIMIT) } : null,
  failedChecks: i.failedChecks?.length ? { items: i.failedChecks.slice(0, RETRY_LIST_LIMIT) } : null,
});
