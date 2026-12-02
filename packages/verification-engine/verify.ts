import type { WorkPackage, VerificationResult } from "../contracts/index.ts";
import { matchesAny } from "../common/glob.ts";
import type { ExecResult } from "../common/fsutil.ts";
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

const SECRET_PATTERNS = [/AKIA[0-9A-Z]{16}/, /-----BEGIN (RSA|EC|OPENSSH) PRIVATE KEY-----/, /sk-[A-Za-z0-9]{32,}/, /ghp_[A-Za-z0-9]{36}/, /xox[bp]-[A-Za-z0-9-]{20,}/];

/**
 * INT-03 independent verification. Runs in a separate process launched by the verification engine —
 * agent-reported completion is never sufficient (§39).
 */
export async function verifyAcceptance(wp: WorkPackage, a: VerifyContext & { diff: string; scope: VerificationResult; reportOutput?: string }): Promise<{ result: VerificationResult; testRun?: ExecResult; workflowEvidence?: ArtifactRef; report?: ArtifactRef }> {
  const checks: VerificationResult["checks"] = [];
  let testRun: ExecResult | undefined;
  let workflowEvidence: ArtifactRef | undefined;
  let report: ArtifactRef | undefined;
  for (const crit of wp.spec.acceptance) {
    switch (crit) {
      case "no_scope_violations": checks.push({ name: crit, passed: a.scope.passed, detail: a.scope.passed ? "all changes within scope" : a.scope.checks.filter((c) => !c.passed).map((c) => `${c.name}: ${c.detail}`).join("; ") }); break;
      case "new_tests_pass":
      case "build_passes": {
        if (!wp.spec.verifyCommand) { checks.push({ name: crit, passed: false, detail: "no verification command declared — cannot independently verify" }); break; }
        if (!a.candidate) { checks.push({ name: crit, passed: false, detail: "candidate commit missing" }); break; }
        const r = testRun ??= await a.run(a.candidate, wp.spec.verifyCommand);
        checks.push({ name: crit, passed: r.code === 0, detail: `exit ${r.code}` });
        break;
      }
      case "no_new_critical_findings": {
        const added = a.diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"));
        const hits = added.filter((l) => SECRET_PATTERNS.some((p) => p.test(l)));
        checks.push({ name: crit, passed: hits.length === 0, detail: hits.length ? `${hits.length} potential secret(s) introduced` : "secret scan clean on added lines" });
        break;
      }
      case "api_contract_conformance": {
        const touchedContracts = a.diff.includes("+++ b/shared/contracts/");
        checks.push({ name: crit, passed: !touchedContracts, detail: touchedContracts ? "approved contract modified by implementation package" : "approved contracts unchanged (structural check)" });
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
