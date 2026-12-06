import { DATA, waitFor } from "./helpers.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPlatform } from "../apps/control-plane/src/platform.ts";
import { checkedGit } from "../packages/common/fsutil.ts";
import { BUNDLES_DIR, keepSnapshot, loadBundle } from "../packages/skills/bundles.ts";
import { lockEntry } from "../packages/skills/lock.ts";
import { discoveryPath, discoveryVersionGap } from "../packages/skills/discovery.ts";
import type { WorkPackage } from "../packages/contracts/index.ts";

process.env.DEVSTUDIO_HARNESS_INTEGRATION = "fixture:acp";
type Fixture = NonNullable<WorkPackage["spec"]["execution"]["fixture"]>;
type Mode = NonNullable<Fixture["acp"]>["skillInventory"];

let platformPromise: ReturnType<typeof createPlatform> | undefined;
async function exercise(mode: Mode, required: boolean) {
  const dir = join(DATA, mode + (required ? "-required" : "-optional"));
  const platform = await (platformPromise ??= createPlatform({ dataDir: DATA, reconcile: false }));
  mkdirSync(dir);
  const source = join(dir, "source");
  mkdirSync(source);
  await checkedGit(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "README.md"), "baseline\n");
  await checkedGit(source, "add", "-A");
  await checkedGit(source, "-c", "user.name=fixture", "-c", "user.email=fixture@local", "commit", "-qm", "baseline");
  const repo = await platform.registerRepository(source);
  const initiative = await platform.createInitiative("Add notes", "Write notes.txt", [repo.id], "feature", { test: "test -f notes.txt" });
  const plan = await platform.planInitiative(initiative.id);
  const wp = plan.packages[0];
  wp.spec.scope = { writable: ["notes.txt"], protected: [] };
  wp.spec.execution.maxAttempts = 1;
  wp.spec.execution.fixture = { stepDelayMs: 5, acp: { skillInventory: mode }, edits: [{ path: "notes.txt", content: "ok\n" }],
    recordPrompt: { prompt: ".devstudio/prompt" } };

  // A separately approved ACP binding, without changing the existing CLI-only pilot or its digest.
  const name = "fixture-skill-staging";
  cpSync(join(BUNDLES_DIR, name), join(dir, name), { recursive: true });
  const file = join(dir, name, "bundle.yaml");
  writeFileSync(file, readFileSync(file, "utf8") + "\n  - { harness: fixture, integrationId: fixture.acp, kind: skill-file, invocation: command }\n");
  const loaded = loadBundle(name, dir);
  keepSnapshot(platform.artifacts, loaded.snapshot);
  const skill = platform.registry.skill("fixture.skill-staging")!;
  wp.spec.skills.push(skill.id);
  wp.spec.skillLock!.push({ ...lockEntry(skill, () => loaded), bindingPolicy: required ? "native-required" : "brief-fallback-allowed" });
  platform.approvePlan(plan.id);
  const ex = await platform.engine.dispatch(plan.id, wp.metadata.id, { harness: "fixture" });
  await waitFor(() => ["Succeeded", "Failed", "Cancelled"].includes(ex.state), 50_000, 30);
  assert.equal(ex.integration?.id, "fixture.acp", ex.error);
  const prompt = join(platform.dataDir, "workspaces", ex.workspaceId!, ".devstudio/prompt");
  return { ex, fact: ex.skillEvidence![0], prompt: existsSync(prompt) ? readFileSync(prompt, "utf8") : undefined };
}

for (const mode of ["plain", "collision", "wrong-digest", "wrong-path", "tamper"] as const) {
  test("required ACP skill blocks before the first prompt on " + mode, async () => {
    const { ex, fact, prompt } = await exercise(mode, true);
    assert.equal(ex.state, "Failed");
    assert.match(ex.error!, /skill binding blocked/);
    assert.equal(fact.advertised.state, "not-advertised");
    assert.equal(fact.invocation.requested, false);
    assert.equal(fact.resolution.route, "blocked");
    assert.equal(ex.sessionId, undefined);
    assert.equal(prompt, undefined);
  });
}
test("ambiguous command falls back to the approved brief before any edits", async () => {
  const { ex, fact, prompt } = await exercise("collision", false);
  assert.equal(ex.state, "Succeeded", ex.error);
  assert.equal(fact.resolution.route, "task-brief");
  assert.equal(fact.advertised.state, "not-advertised");
  assert.match(fact.invocation.requestedVia!, /task brief/);
  assert.doesNotMatch(prompt!, /^\//);
});
for (const mode of ["valid", "rotate", "revoke"] as const) {
  test("fixture binds the first command and retains the actual read after " + mode, async () => {
    const { ex, fact, prompt } = await exercise(mode, mode !== "revoke");
    assert.equal(ex.state, "Succeeded", ex.error);
    assert.match(prompt!, /^\/fixture-skill-staging\n/);
    assert.equal(fact.invocation.observed, "observed");
    assert.equal(fact.advertised.state, mode === "revoke" ? "not-advertised" : "advertised");
    assert.equal(fact.verified.state, "passed");
    assert.equal(ex.availableCommands!["fixture-root"].some(c => c.name === "verify"), mode !== "valid");
  });
}
for (const mode of ["no-load", "revoke"] as const) {
  test("a required invocation fails closed on " + mode, async () => {
    const { ex, fact } = await exercise(mode, true);
    assert.equal(ex.state, "Failed", ex.error);
    assert.equal(fact.resolution.route, "native");
    assert.equal(fact.invocation.observed, mode === "revoke" ? "observed" : "not-observed");
    assert.equal(fact.advertised.state, mode === "revoke" ? "not-advertised" : "advertised");
  });
}
test("OpenCode ACP uses the documented plural project root only on qualified versions", () => {
  assert.equal(discoveryPath("opencode.acp", "notes"), ".opencode/skills/notes");
  assert.ok(discoveryVersionGap("opencode.acp", "1.0.190"));
  assert.equal(discoveryVersionGap("opencode.acp", "1.19.6"), undefined);
});
