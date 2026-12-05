import type { WorkPackage, VerificationResult } from "../contracts/index.ts";
import { matchesAny } from "../common/glob.ts";
import { git, type ExecResult } from "../common/fsutil.ts";
import type { ArtifactRef } from "../contracts/index.ts";
import { AUDIT_VERIFIER, FINDINGS_VERIFIER, verifyFindings, type VerifyContext } from "./workflows.ts";
import { changeVerifiers } from "./comparison.ts";

/** INT-02 scope validation: every changed file must be writable and none may be protected. */
export function validateScope(wp: WorkPackage, changedFiles: string[]): VerificationResult {
  const checks = changedFiles.map((f) => {
    const prot = matchesAny(f, wp.spec.scope.protected);
    const writable = wp.spec.output !== "report" && matchesAny(f, wp.spec.scope.writable);
    return { name: f, passed: writable && !prot, detail: prot ? "protected path modified" : writable ? "within writable scope" : "outside writable scope" };
  });
  if (!changedFiles.length && wp.spec.output !== "report") checks.push({ name: "changes", passed: false, detail: "no changes produced" });
  return { passed: checks.every((c) => c.passed), checks };
}

/** Known credential formats only. This is a safety net for obvious leaks, not a general security scan. */
const SECRET_PATTERNS = [
  /AKIA[0-9A-Z]{16}/, /-----BEGIN (RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY( BLOCK)?-----/,
  /sk-ant-[A-Za-z0-9_-]{20,}/, /sk-[A-Za-z0-9]{32,}/, /gh[pousr]_[A-Za-z0-9]{36,}/, /github_pat_[A-Za-z0-9_]{22,}/,
  /xox[abprs]-[A-Za-z0-9-]{20,}/, /glpat-[A-Za-z0-9_-]{20,}/, /sk_live_[0-9a-zA-Z]{24,}/, /AIza[0-9A-Za-z_-]{35}/,
];

/**
 * Criterion names. The first three were renamed because the old names claimed more than the checks prove; saved plans
 * still carry the old names, so they stay accepted as aliases and are reported under the new name.
 */
const ALIASES: Record<string, string> = {
  new_tests_pass: "tests_pass",
  no_new_critical_findings: "no_secrets_added",
  api_contract_conformance: "contracts_untouched",
};
export const canonicalCriterion = (name: string) => ALIASES[name] ?? name;

const CRITERION_HELP: Record<string, string> = {
  no_scope_violations: "change only files inside the writable scope",
  tests_pass: "the verification command must exit 0 on a clean checkout",
  tests_added: "add or update at least one test file (advisory: a warning, not a failure)",
  no_secrets_added: "do not add credentials or private keys",
  contracts_untouched: "do not modify approved contract files",
  version_raised: "raise the version in package.json to one that has not been published",
};
/** One line a person or agent can read to know what a criterion requires. */
export const describeCriterion = (name: string) => {
  const c = canonicalCriterion(name);
  return CRITERION_HELP[c] ? `${c} — ${CRITERION_HELP[c]}` : c;
};

const TEST_FILE = [
  /(^|\/)(tests?|__tests__|specs?|e2e)\//i, /\.(test|spec)\.[cm]?[jt]sx?$/i, /_test\.(go|py|rb|rs)$/i, /(^|\/)test_[^/]+\.py$/i,
  /[^/]*(Tests?|Spec)\.(java|kt|cs|swift|scala)$/, /(^|\/)src\/test\//,
];
/** Paths touched by a unified diff (the post-image path of each file header). */
export const changedPaths = (diff: string) => [...diff.matchAll(/^diff --git a\/.+? b\/(.+)$/gm)].map((m) => m[1]);
export const isTestFile = (path: string) => TEST_FILE.some((p) => p.test(path));

const semver = (text?: string) => {
  const m = text?.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] } : undefined;
};
/** True when `next` is a later version than `before`. A change of pre-release tag on the same numbers counts as new. */
export function isLaterVersion(before?: string, next?: string) {
  const a = semver(before), b = semver(next);
  if (!b) return false;
  if (!a) return true;
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return b.core[i] > a.core[i];
  // same numbers: a release after its pre-release, or a different pre-release tag, is new; a pre-release after the release is not
  return a.pre !== b.pre && !(a.pre === undefined && b.pre !== undefined);
}

/** A step that publishes its package has to bring the version forward, or the registry would refuse it at delivery. */
async function versionRaised(wp: WorkPackage, a: VerifyContext) {
  const dirs = wp.spec.publish?.dirs?.length ? wp.spec.publish.dirs : ["."];
  const read = async (commit: string, path: string) => {
    const shown = await git(a.source, "show", `${commit}:${path}`);
    if (shown.code) return undefined;
    try { return (JSON.parse(shown.stdout) as { version?: string }).version; } catch { return undefined; }
  };
  const lines: string[] = [];
  let passed = true;
  for (const dir of dirs) {
    const path = dir === "." ? "package.json" : `${dir}/package.json`;
    const before = await read(a.baseline, path), now = a.candidate ? await read(a.candidate, path) : undefined;
    const ok = isLaterVersion(before, now);
    if (!ok) passed = false;
    lines.push(`${dir === "." ? "package.json" : path}: ${before ?? "none"} → ${now ?? "unreadable"}${ok ? "" : " (the version must be raised)"}`);
  }
  return { passed, detail: lines.join("; ") };
}

/**
 * INT-03 independent verification. Runs in a separate process launched by the verification engine —
 * agent-reported completion is never sufficient (§39).
 */
export async function verifyAcceptance(wp: WorkPackage, a: VerifyContext & { diff: string; scope: VerificationResult; reportOutput?: string }): Promise<{ result: VerificationResult; testRun?: ExecResult; workflowEvidence?: ArtifactRef; report?: ArtifactRef }> {
  const checks: VerificationResult["checks"] = [];
  let testRun: ExecResult | undefined;
  let workflowEvidence: ArtifactRef | undefined;
  let report: ArtifactRef | undefined;
  for (const declared of wp.spec.acceptance) {
    const crit = canonicalCriterion(declared);
    switch (crit) {
      case "no_scope_violations": checks.push({ name: crit, passed: a.scope.passed, detail: a.scope.passed ? "all changes within scope" : a.scope.checks.filter((c) => !c.passed).map((c) => `${c.name}: ${c.detail}`).join("; ") }); break;
      case "tests_pass":
      case "build_passes": {
        if (!wp.spec.verifyCommand) { checks.push({ name: crit, passed: false, detail: "no verification command declared — cannot independently verify" }); break; }
        if (!a.candidate) { checks.push({ name: crit, passed: false, detail: "candidate commit missing" }); break; }
        const r = testRun ??= await a.run(a.candidate, wp.spec.verifyCommand);
        checks.push({ name: crit, passed: r.code === 0, detail: `exit ${r.code}` });
        break;
      }
      case "tests_added": {
        const files = changedPaths(a.diff);
        const tests = files.filter(isTestFile);
        // Advisory by decision: a missing test is a warning for the reviewer, not a failed run.
        checks.push(tests.length
          ? { name: crit, passed: true, detail: `${tests.length} test file(s) added or changed: ${tests.slice(0, 3).join(", ")}${tests.length > 3 ? "…" : ""}` }
          : { name: crit, passed: true, level: "warn", detail: files.length ? "no test file was added or changed" : "no changes to inspect" });
        break;
      }
      case "no_secrets_added": {
        const added = a.diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"));
        const hits = added.filter((l) => SECRET_PATTERNS.some((p) => p.test(l)));
        checks.push({ name: crit, passed: hits.length === 0, detail: hits.length ? `${hits.length} added line(s) match a known credential format` : `no known credential formats in added lines (${SECRET_PATTERNS.length} patterns)` });
        break;
      }
      case "contracts_untouched": {
        const touchedContracts = a.diff.includes("+++ b/shared/contracts/");
        checks.push({ name: crit, passed: !touchedContracts, detail: touchedContracts ? "approved contract modified by implementation package" : "no contract files modified (does not check API compatibility)" });
        break;
      }
      case "version_raised": {
        const result = await versionRaised(wp, a);
        checks.push({ name: crit, ...result });
        break;
      }
      case AUDIT_VERIFIER:
      case FINDINGS_VERIFIER: {
        if (crit === AUDIT_VERIFIER && !wp.spec.checks?.controls?.length) {
          checks.push({ name: crit, passed: false, detail: "approved control set is required" });
          break;
        }
        const { evidence, ...result } = await verifyFindings(a, a.scope.passed,
          crit === AUDIT_VERIFIER ? wp.spec.checks?.controls : undefined, a.reportOutput, wp.spec.repositories[0]?.folder);
        report = evidence;
        checks.push({ name: crit, ...result });
        break;
      }
      default: {
        const verifier = changeVerifiers.get(crit);
        if (!verifier) {
          checks.push({ name: crit, passed: false, detail: "no verifier registered for this criterion" });
          break;
        }
        const { evidence, ...result } = await verifier(wp, a);
        workflowEvidence = evidence;
        checks.push({ name: crit, ...result });
      }
    }
  }
  return { result: { passed: checks.every((c) => c.passed), checks }, testRun, workflowEvidence, report };
}
