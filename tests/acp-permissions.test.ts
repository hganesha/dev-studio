import { test } from "node:test";
import assert from "node:assert/strict";
import { permissionRules, permissionDecision, onceOption } from "../adapters/harness-acp/permissions.ts";
import type { AgentContextBundle, RuntimeHandle } from "../packages/contracts/index.ts";

const rules = (runtime = "native", output = "change", verifyCommand = "npm test --silent") => permissionRules(
  { runtime, workspacePath: "/repo" } as RuntimeHandle,
  { workPackage: { spec: { scope: { writable: ["src/**"], protected: ["src/private/**"] }, output, verifyCommand } } } as AgentContextBundle);
test("ACP translates Claude's scoped verification and inspection policy to single-use decisions", () => {
  const native = rules();
  for (const command of ["npm test", "npm test --silent", "git diff --stat", "git status", "ls", "pwd"]) {
    assert.equal(permissionDecision({ kind: "execute", rawInput: { command } }, native, true).outcome, "allow_once", command);
  }
  for (const command of ["npm testing", "npm test\nwhoami", "npm test; pwd", "npm test > outside", "npm test && pwd",
    "npm test | cat", "npm test $(pwd)", "npm test `pwd`", "npm test --script-shell=/tmp/wrapper", "git diff --output=outside", "env npm test", "npm install", "curl example.org"]) {
    assert.equal(permissionDecision({ kind: "execute", rawInput: { command } }, native, true).outcome, "reject_once", command);
  }
  for (const [verify, accepted] of [["cd app && ./gradlew test | tail -20", "./gradlew test"], ["node test.cjs", "node test.cjs"],
    ["(cd api && npm test) && (cd web && npm test)", "npm test"], ["cd app && mvn -q test", "mvn"]]) {
    assert.equal(permissionDecision({ kind: "execute", rawInput: { command: accepted } }, rules("native", "change", verify), true).outcome, "allow_once");
  }
  assert.equal(permissionDecision({ kind: "execute", rawInput: { command: "npm install" } }, rules("docker"), true).outcome, "allow_once");
  assert.equal(permissionDecision({ kind: "fetch" }, rules("docker"), true).outcome, "reject_once");
  assert.equal(permissionDecision({ kind: "read", rawInput: { command: "unknown" } }, native, true).outcome, "reject_once");
});
test("ACP write scope and read-only reviews apply to root and nested permissions", () => {
  const edit = (path: string) => ({ kind: "edit", rawInput: { path } });
  for (const path of ["/outside", "../escape", "src/private/file", "src/../.git/config"]) {
    assert.equal(permissionDecision(edit(path), rules(), true).outcome, "reject_once");
  }
  assert.equal(permissionDecision(edit("src/a.ts"), rules(), true).outcome, "allow_once");
  assert.equal(permissionDecision(edit("src/a.ts"), rules("native", "report"), true).outcome, "reject_once");
  assert.equal(permissionDecision({ kind: "other" }, rules(), false).outcome, "reject_once");
  assert.equal(permissionDecision({ kind: "other" }, rules(), true).outcome, "ask");
  assert.equal(permissionDecision({ kind: "read" }, rules("native", "report"), true).outcome, "allow_once");
});
test("ACP never grants or rejects permanently, even when only permanent options exist", () => {
  const always = [{ optionId: "permanent", kind: "allow_always" }, { optionId: "denied", kind: "reject_always" }];
  assert.deepEqual(onceOption(always, "allow_once"), { outcome: "cancelled" });
  assert.deepEqual(onceOption(always, "reject_once"), { outcome: "cancelled" });
  assert.deepEqual(onceOption([...always, { optionId: "permanent", kind: "allow_once" }], "allow_once"), { outcome: "cancelled" });
  assert.deepEqual(onceOption([...always, { optionId: "temporary", kind: "allow_once" }], "allow_once"), { outcome: "selected", optionId: "temporary" });
});
