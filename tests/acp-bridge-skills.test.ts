import { test } from "node:test";
import assert from "node:assert/strict";
import type { SkillEvidence } from "../packages/contracts/index.ts";
import { BridgeSkillCommands } from "../adapters/harness-acp/skill-commands.ts";

const file = "/workspace/.claude/skills/review/SKILL.md";
const command = (skillPath = file, kind = "skill") => ({ name: "review", _meta: { jetbrains: { air: { kind, skillPath } } } });
function gate(intact = true, required = true) {
  const evidence: SkillEvidence = {
    integrationId: "claude.acp", skillId: "review", version: "1", digest: "lock", bundleDigest: "bundle",
    bindingPolicy: required ? "native-required" : "brief-fallback-allowed",
    resolution: { route: "native", candidates: [], binding: {
      harness: "claude", integrationId: "claude.acp", invocation: "command", kind: "skill-file",
    } },
    staged: { state: "staged", path: ".claude/skills/review", detail: "" },
    advertised: { state: "not-observable", detail: "" }, invocation: { requested: false, observed: "not-observable", detail: "" },
    verified: { state: "not-run", detail: "" },
  };
  return { evidence, commands: new BridgeSkillCommands([evidence], "/workspace", () => intact, () => {}) };
}

test("Claude ACP requires the unique AIR skill identity, locked file and intact bundle before dispatch", () => {
  for (const rows of [[{ name: "review" }], [command("/other/SKILL.md")], [command(file, "command")], [command(), command()]]) {
    const { evidence, commands } = gate();
    commands.update(rows);
    assert.throws(() => commands.firstPrompt("brief"), /skill binding blocked/);
    assert.equal(evidence.invocation.requested, false);
  }
  const changed = gate(false);
  changed.commands.update([command()]);
  assert.throws(() => changed.commands.firstPrompt("brief"), /skill binding blocked/);
  const optional = gate(true, false);
  optional.commands.update([{ name: "review" }]);
  assert.equal(optional.commands.firstPrompt("brief"), "brief");
  assert.equal(optional.evidence.resolution.route, "task-brief");
});

test("Claude ACP distinguishes command discovery, dispatch, a completed read and revocation", () => {
  const { evidence, commands } = gate();
  commands.update([command()]);
  assert.equal(evidence.advertised.state, "advertised");
  assert.equal(commands.firstPrompt("brief"), "/review\nbrief");
  commands.read("/other/SKILL.md");
  assert.throws(() => commands.finished(), /not observed/);
  commands.read(file);
  commands.finished();
  assert.equal(evidence.invocation.observed, "observed");
  assert.throws(() => commands.update([]), /revoked/);
});
