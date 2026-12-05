import "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeAdapter } from "../adapters/harness-claude/index.ts";
import { claudeToolPolicy, commandPrefixes } from "../adapters/harness-claude/index.ts";

const ctx = (spec: object): any => ({ workPackage: { spec } });
const rt = (runtime: string): any => ({ runtime, workspacePath: "/w" });
const allowed = (args: string[]) => {
  const i = args.indexOf("--allowedTools"); if (i < 0) return [];
  const rest = args.slice(i + 1); const end = rest.findIndex((a) => a.startsWith("--")); return end < 0 ? rest : rest.slice(0, end);
};
const denied = (args: string[]) => {
  const i = args.indexOf("--disallowedTools"); if (i < 0) return [];
  const rest = args.slice(i + 1); const end = rest.findIndex((a) => a.startsWith("--")); return end < 0 ? rest : rest.slice(0, end);
};

test("verification commands become narrow shell rules", () => {
  assert.deepEqual(commandPrefixes("npm test --silent"), ["npm test"]);
  assert.deepEqual(commandPrefixes("cd 'services/api' && mvn -q test"), ["mvn"], "a flag is not an action, so only the tool is allowed");
  assert.deepEqual(commandPrefixes("cd app && ./gradlew test | tail -20"), ["./gradlew test", "tail"]);
  assert.deepEqual(commandPrefixes("node test.cjs"), ["node test.cjs"]);
  assert.deepEqual(commandPrefixes(undefined), []);
  assert.deepEqual(commandPrefixes("(cd 'api' && npm test) && (cd 'web' && npm test)"), ["npm test"], "subshell parentheses never leak into a rule");
  const rules = allowed(claudeToolPolicy(rt("native"), ctx({ verifyCommand: "(cd 'api' && mvn -q test) && (cd 'web' && npm test)", output: "change" })));
  assert.ok(rules.includes("Bash(mvn:*)") && rules.includes("Bash(npm test:*)"));
  assert.ok(rules.every((rule) => !/[(){}]/.test(rule.replace(/^Bash\(|:\*\)$/g, ""))), "no malformed rule");
});

test("native runs get a scoped shell, no web tools and no blanket Bash", () => {
  const args = claudeToolPolicy(rt("native"), ctx({ verifyCommand: "npm test --silent", output: "change" }));
  const tools = allowed(args);
  assert.ok(tools.includes("Bash(npm test:*)"), "can run its own verification command");
  assert.ok(tools.includes("Bash(git diff:*)") && tools.includes("Write") && tools.includes("Edit"));
  assert.ok(!tools.includes("Bash"), "no unrestricted shell on the developer's machine");
  assert.ok(!tools.some((t) => /curl|wget|ssh|rm|sudo/.test(t)));
  for (const redirectable of ["cat", "head", "tail", "mkdir"]) assert.ok(!tools.includes(`Bash(${redirectable}:*)`), `${redirectable} is redundant: Claude Code auto-approves reads and the Write tool creates files`);
  assert.deepEqual(denied(args), ["WebFetch", "WebSearch"]);
});

test("docker runs get a full shell because the container is the boundary", () => {
  const tools = allowed(claudeToolPolicy(rt("docker"), ctx({ verifyCommand: "npm test", output: "change" })));
  assert.ok(tools.includes("Bash") && tools.includes("Write"));
});

test("review packages keep the read-only behaviour", () => {
  assert.deepEqual(claudeToolPolicy(rt("native"), ctx({ output: "report" })), ["--permission-mode", "acceptEdits"]);
});

test("the adapter passes the policy through to the launch command", async () => {
  const lc = await claudeAdapter().prepare(
    { ...ctx({ title: "t", objective: "o", verifyCommand: "npm test", output: "change", repositories: [{}], scope: { writable: ["**"], protected: [] }, execution: {} }),
      workPackage: { metadata: { id: "WP-01", revision: 1 }, spec: { title: "t", objective: "o", verifyCommand: "npm test", output: "change", repositories: [{}], scope: { writable: ["**"], protected: [] } } },
      codingStandards: [], acceptanceCriteria: ["tests_pass", "tests_added"] } as any,
    { runtime: "native", workspacePath: "/w", env: {} } as any);
  assert.equal(lc.command, "claude");
  assert.ok(lc.args.includes("--allowedTools") && lc.args.includes("Bash(npm test:*)"));
  assert.match(lc.args[1], /tests_added — add or update at least one test file/, "the brief tells the agent what each criterion requires");
});
