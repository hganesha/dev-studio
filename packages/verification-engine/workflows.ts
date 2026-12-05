import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { WorkPackage, WorkflowChecks } from "../contracts/index.ts";
import type { ArtifactStore } from "../artifact-store/cas.ts";
import { checkedGit, git } from "../common/fsutil.ts";
import type { VerifyTree } from "./runtime.ts";

export const REGRESSION_VERIFIER = "regression@1";
export const FINDINGS_VERIFIER = "findings@1";
export const AUDIT_VERIFIER = "control-evidence@1";
export const REPORT_FILE = ".devstudio/findings.json";
const MAX_REPORT_BYTES = 256_000;

const hasText = (value: unknown): value is string => typeof value === "string" && !!value.trim();

export function validateChecks(checks?: WorkflowChecks, isRepositoryOverride = false) {
  if (checks === undefined) return;
  if (!checks || typeof checks !== "object" || Array.isArray(checks)) throw new Error("checks must be an object");
  if (checks.preview !== undefined) {
    const { preview } = checks;
    if (!preview || !isSourcePath(preview.path) || !preview.path.endsWith(".html") ||
        (preview.build !== undefined && !hasText(preview.build))) {
      throw new Error("checks.preview requires a repository-relative .html path and an optional build command");
    }
  }
  for (const key of ["test", "probe", "targetProbe", "sourceProbe", "prepare", "recover", "expectedFailure", "metricUnit"] as const) {
    const value = checks[key];
    if (value !== undefined && !hasText(value)) throw new Error(`checks.${key} must be a nonempty string`);
  }
  if (checks.expectedInventory !== undefined &&
      (typeof checks.expectedInventory !== "string" || !/^artifact:\/\/sha256\/[0-9a-f]{64}$/.test(checks.expectedInventory))) {
    throw new Error("checks.expectedInventory must be a content-addressed artifact reference");
  }
  for (const key of ["testFiles", "inputFiles", "controls", "services", "migrationOrder"] as const) {
    const list = checks[key];
    const check = key === "testFiles" || key === "inputFiles" ? isSourcePath : hasText;
    const required = key === "controls" || key === "migrationOrder";
    if (list !== undefined && (!Array.isArray(list) || required && !list.length || !list.every(check) || new Set(list).size !== list.length)) {
      throw new Error(`checks.${key} must be a ${required ? "nonempty " : ""}list of distinct ${check === isSourcePath ? "repository-relative paths" : "strings"}`);
    }
  }
  for (const key of ["tolerance", "minimumImprovementPct"] as const) {
    const value = checks[key];
    if (value !== undefined && (!Number.isFinite(value) || value < 0 || key === "minimumImprovementPct" && value === 0)) {
      throw new Error(`checks.${key} must be a finite ${key === "minimumImprovementPct" ? "positive" : "nonnegative"} number`);
    }
  }
  if (checks.direction !== undefined && !["lower", "higher"].includes(checks.direction)) throw new Error("checks.direction must be lower or higher");
  if (checks.samples !== undefined && (!Number.isSafeInteger(checks.samples) || checks.samples < 3 || checks.samples > 15)) {
    throw new Error("checks.samples must be an integer from 3 to 15");
  }
  const matrix = checks.compatibility;
  if (matrix !== undefined && (!Array.isArray(matrix) || !matrix.length || matrix.length > 12 ||
      !matrix.every(entry => entry && hasText(entry.name) && hasText(entry.command)) ||
      new Set(matrix.map(entry => entry.name)).size !== matrix.length)) {
    throw new Error("checks.compatibility must contain 1 to 12 distinct named commands");
  }
  if (isRepositoryOverride && (checks.byRepository !== undefined || checks.migrationOrder !== undefined)) {
    throw new Error("repository overrides cannot contain nested overrides or migration order");
  }
  if (checks.byRepository !== undefined) {
    if (!checks.byRepository || typeof checks.byRepository !== "object" || Array.isArray(checks.byRepository)) {
      throw new Error("checks.byRepository must map repository IDs to verification inputs");
    }
    for (const [key, value] of Object.entries(checks.byRepository)) {
      if (!hasText(key) || !value) throw new Error("checks.byRepository requires a repository ID and verification inputs");
      validateChecks(value, true);
    }
  }
}

function isSourcePath(value: unknown): value is string {
  return typeof value === "string" && !/[\x00-\x1f\\]/.test(value) && value.split("/").every(part =>
    part && part !== ".." && part !== "." && part !== ".git" && part !== ".devstudio");
}

export type VerifyContext = {
  source: string;
  baseline: string;
  candidate?: string;
  run: (commit: string, command: string, overlay?: { commit: string; paths: string[] }) => ReturnType<VerifyTree>;
  artifacts: ArtifactStore;
  checkReport?: (json: string) => void;
};

export async function verifyRegression(wp: WorkPackage, ctx: VerifyContext) {
  const { probe, expectedFailure, testFiles = [] } = wp.spec.checks ?? {};
  if (!probe || !expectedFailure || !ctx.candidate) return { passed: false, detail: "approved probe, expected failure and candidate commit required" };
  const baseline = await ctx.run(ctx.baseline, probe, { commit: ctx.candidate, paths: testFiles });
  const candidate = await ctx.run(ctx.candidate, probe);
  const reproduced = baseline.code > 0 && baseline.code < 126 && (baseline.stdout + "\n" + baseline.stderr).includes(expectedFailure);
  const passed = reproduced && candidate.code === 0;
  const evidence = ctx.artifacts.putJson({ verifier: REGRESSION_VERIFIER, probe, expectedFailure, testFiles,
    baseline: { commit: ctx.baseline, ...baseline }, candidate: { commit: ctx.candidate, ...candidate }, passed });
  return { passed, detail: `baseline exit ${baseline.code}, expected failure ${reproduced ? "observed" : "missing"}, candidate exit ${candidate.code}`, evidence };
}

interface SourceCitation { path: string; line: number; evidence: string }
interface ControlAssessment {
  id: string;
  status: "passed" | "failed" | "unassessed";
  summary: string;
  citations: SourceCitation[];
}

export interface FindingsReport {
  controls?: ControlAssessment[];
  reviewedPaths: string[];
  findings: { path: string; line: number; severity: "critical" | "high" | "medium" | "low"; summary: string; evidence: string }[];
}

async function readSource(source: string, baseline: string, path: string) {
  const entry = await checkedGit(source, "--literal-pathspecs", "ls-tree", "-z", baseline, "--", path);
  const object = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)?.[1];
  if (!object) throw new Error(`not a regular file in the approved source: ${path}`);
  const result = await git(source, "cat-file", "blob", object);
  if (result.code) throw new Error(`cannot read approved source: ${path}`);
  return result.stdout.split(/\r?\n/);
}

function readReport(source: string): string {
  const path = join(source, REPORT_FILE);
  if (realpathSync(path) !== join(realpathSync(source), REPORT_FILE)) throw new Error("report is outside the private output directory");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_REPORT_BYTES) throw new Error("report must be a regular JSON file of at most 256 KB");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export async function verifyFindings(ctx: VerifyContext, zeroEdits: boolean, approvedControls?: string[], reportOutput?: string, folder?: string) {
  if (!zeroEdits) return { passed: false, detail: "report execution changed source files" };
  try {
    if (reportOutput !== undefined && (!reportOutput.trim() || Buffer.byteLength(reportOutput) > MAX_REPORT_BYTES)) {
      throw new Error("final reply must contain a JSON report of at most 256 KB");
    }
    const text = reportOutput ?? readReport(ctx.source);
    ctx.checkReport?.(text);
    const report: FindingsReport = JSON.parse(text);
    ctx.checkReport?.(JSON.stringify(report));
    if (!report || !Array.isArray(report.reviewedPaths) || !report.reviewedPaths.length || !report.reviewedPaths.every(isSourcePath) ||
        new Set(report.reviewedPaths).size !== report.reviewedPaths.length || !Array.isArray(report.findings)) {
      throw new Error("report requires distinct reviewedPaths and an explicit findings array");
    }
    const lines = new Map<string, string[]>();
    for (const path of report.reviewedPaths) {
      if (folder && !path.startsWith(folder + "/")) throw new Error("reviewed path is outside the selected source folder");
      lines.set(path, await readSource(ctx.source, ctx.baseline, path));
    }
    const cite = (citation: SourceCitation) => {
      if (!citation || !isSourcePath(citation.path) || !Number.isSafeInteger(citation.line) || citation.line < 1 ||
          !hasText(citation.evidence) || !lines.get(citation.path)?.[citation.line - 1]?.includes(citation.evidence)) {
        throw new Error(`evidence does not match a reviewed source line at ${citation?.path ?? "?"}:${citation?.line ?? "?"}`);
      }
      return { path: citation.path, line: citation.line, evidence: citation.evidence };
    };
    const findings = report.findings.map(finding => {
      if (!finding || !["critical", "high", "medium", "low"].includes(finding.severity) || !hasText(finding.summary)) {
        throw new Error("each finding requires a severity and summary");
      }
      return { ...cite(finding), severity: finding.severity, summary: finding.summary };
    });
    let controls: ControlAssessment[] | undefined;
    if (approvedControls) {
      if (!approvedControls.length || !Array.isArray(report.controls) || report.controls.length !== approvedControls.length ||
          new Set(report.controls.map(control => control?.id)).size !== approvedControls.length) {
        throw new Error("audit requires exactly one assessment for each approved control");
      }
      controls = approvedControls.map(id => {
        const control = report.controls!.find(entry => entry?.id === id);
        if (!control || !["passed", "failed", "unassessed"].includes(control.status) || !hasText(control.summary) ||
            !Array.isArray(control.citations) || control.status !== "unassessed" && !control.citations.length) {
          throw new Error(`audit control ${id} lacks a status, summary, or required source citations`);
        }
        return { id, status: control.status, summary: control.summary, citations: control.citations.map(cite) };
      });
    }
    const evidence = ctx.artifacts.putJson({ verifier: controls ? AUDIT_VERIFIER : FINDINGS_VERIFIER,
      baseline: ctx.baseline, reviewedPaths: report.reviewedPaths, findings, controls });
    return { passed: true, detail: controls
      ? `${controls.length} control assessments checked against ${lines.size} reviewed file(s)`
      : `${findings.length} finding(s) checked against ${lines.size} reviewed file(s)`, evidence };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { passed: false, detail };
  }
}
