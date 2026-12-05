import "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalCriterion, changedPaths, describeCriterion, isTestFile, verifyAcceptance } from "../packages/verification-engine/verify.ts";

const wp = (acceptance: string[], verifyCommand?: string): any => ({
  apiVersion: "devstudio/v1", kind: "WorkPackage", metadata: { id: "WP-01", initiativeId: "I", revision: 1 },
  spec: { title: "t", type: "implementation", repositories: [{ id: "R", baseline: "abc" }], objective: "o", dependencies: [],
    scope: { writable: ["**"], protected: [] }, skills: [], capabilities: [], acceptance, verifyCommand,
    execution: { preferredHarness: "fixture", fallbackHarnesses: [], maxAttempts: 1, timeoutMinutes: 1 }, delivery: { strategy: "integration-queue", approvalRequired: true } },
});
const scope = { passed: true, checks: [] };
const ctx = (diff: string, exit = 0): any => ({
  source: "/x", baseline: "abc", candidate: "def", diff, scope,
  run: async () => ({ code: exit, stdout: "", stderr: "" }), artifacts: {},
});
const diffOf = (...files: string[]) => files.map((f) => `diff --git a/${f} b/${f}\n+++ b/${f}\n+x`).join("\n");

test("legacy criterion names still resolve and are reported under the new names", async () => {
  assert.equal(canonicalCriterion("new_tests_pass"), "tests_pass");
  assert.equal(canonicalCriterion("no_new_critical_findings"), "no_secrets_added");
  assert.equal(canonicalCriterion("api_contract_conformance"), "contracts_untouched");
  assert.equal(canonicalCriterion("no_scope_violations"), "no_scope_violations");
  // a plan approved before the rename carries the old names and must keep verifying
  const { result } = await verifyAcceptance(wp(["new_tests_pass", "no_scope_violations", "no_new_critical_findings"], "npm test"), ctx(diffOf("src/a.js", "test/a.test.js")));
  assert.deepEqual(result.checks.map((c) => c.name), ["tests_pass", "no_scope_violations", "no_secrets_added"]);
  assert.equal(result.passed, true);
});

test("tests_pass is the exit code of the verification command and nothing more", async () => {
  const failing = await verifyAcceptance(wp(["tests_pass"], "npm test"), ctx(diffOf("src/a.js"), 1));
  assert.equal(failing.result.passed, false);
  const passing = await verifyAcceptance(wp(["tests_pass"], "npm test"), ctx(diffOf("src/a.js"), 0));
  assert.equal(passing.result.passed, true, "tests_pass alone does not require new tests");
});

test("tests_added warns without failing when a change carries no test file", async () => {
  const none = (await verifyAcceptance(wp(["tests_added"]), ctx(diffOf("src/a.js", "README.md")))).result;
  assert.equal(none.passed, true, "advisory by decision: never fails the run");
  assert.equal(none.checks[0].level, "warn");
  assert.match(none.checks[0].detail, /no test file/);
  const some = (await verifyAcceptance(wp(["tests_added"]), ctx(diffOf("src/a.js", "test/a.test.js")))).result;
  assert.equal(some.checks[0].level, undefined);
  assert.match(some.checks[0].detail, /test\/a\.test\.js/);
});

test("test files are recognised across common layouts", () => {
  for (const f of ["test/a.js", "tests/x.py", "src/__tests__/a.ts", "a.test.ts", "b.spec.jsx", "svc/pkg/foo_test.go", "tests/test_x.py", "test_x.py", "src/test/java/FooTest.java", "App/Tests/AppTests.swift", "e2e/onboarding.spec.ts"]) {
    assert.equal(isTestFile(f), true, f);
  }
  for (const f of ["src/latest.js", "src/contest.ts", "README.md", "docs/testing.md", "src/attest.py"]) assert.equal(isTestFile(f), false, f);
  assert.deepEqual(changedPaths(diffOf("a/b.js", "c.js")), ["a/b.js", "c.js"]);
});

test("no_secrets_added flags known credential formats on added lines only", async () => {
  const run = async (line: string) => (await verifyAcceptance(wp(["no_secrets_added"]), ctx(`diff --git a/a b/a\n+++ b/a\n${line}`))).result;
  assert.equal((await run("+const k = 'AKIAABCDEFGHIJKLMNOP';")).passed, false);
  assert.equal((await run("+key = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz'")).passed, false);
  assert.equal((await run("+token: ghp_" + "a".repeat(36))).passed, false);
  assert.equal((await run("-const k = 'AKIAABCDEFGHIJKLMNOP';")).passed, true, "removed lines are not additions");
  assert.equal((await run("+const greeting = 'hello';")).passed, true);
});

test("every default criterion can be described for the agent brief", () => {
  for (const c of ["tests_pass", "tests_added", "no_secrets_added", "contracts_untouched", "no_scope_violations", "new_tests_pass"]) {
    assert.match(describeCriterion(c), /—/, c);
  }
  assert.equal(describeCriterion("custom_check"), "custom_check");
});
