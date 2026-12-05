import assert from "node:assert/strict";
import { test } from "node:test";
import { selectIntegration } from "../adapters/harness-common/registry.ts";
import { ComponentRegistry } from "../packages/environment-factory/component-registry.ts";
import type { RunnerRegistration } from "../packages/contracts/index.ts";

const available = { ok: true, at: "2026-12-05T00:00:00Z", version: "0.171.0" };
const probes: NonNullable<RunnerRegistration["integrationProbes"]> = {
  "codex.exec": available, "codex.app-server": available, "fixture.cli": available,
  "fixture.acp": { ...available, version: "1" }, "claude.cli": available,
};
const digest = "sha256:" + "0".repeat(64);

test("a saved plan with no settings uses the runner's Codex probe and freezes its launch descriptor", () => {
  const { descriptor, integration } = selectIntegration("codex", undefined, probes, digest, {});
  assert.deepEqual(descriptor, { v: 1, harness: "codex", integrationId: "codex.app-server", requirement: "auto",
    expectedVersion: available.version, contextDigest: digest });
  assert.ok(Object.isFrozen(descriptor));
  assert.equal(integration.requested, "auto");
  const older = { ...probes, "codex.app-server": { ...available, ok: false } };
  assert.equal(selectIntegration("codex", undefined, older, digest, {}).descriptor.integrationId, "codex.exec");
});

test("per-harness operator overrides win over registry settings and an unavailable required mode keeps its reason", () => {
  const settings = { integration: "codex.app-server", protocol: "cli" } as const;
  const env = { DEVSTUDIO_HARNESS_INTEGRATION: "claude:cli,codex:exec" };
  const { descriptor } = selectIntegration("codex", settings, probes, digest, env);
  assert.equal(descriptor.integrationId, "codex.exec");
  assert.equal(descriptor.requirement, "required");
  const unavailable = selectIntegration("codex", settings, { "codex.app-server": { ...available, ok: false, detail: "old binary" } }, digest, {});
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.integration.id, "codex.app-server");
  assert.match(unavailable.integration.reason, /old binary/);
  assert.throws(() => selectIntegration("pi", undefined, {}, digest, { DEVSTUDIO_HARNESS_INTEGRATION: "pi:codex.exec" }), /for pi/);
});

test("the registry defaults to CLI and protocol auto chooses only a verified, responding ACP agent", () => {
  const registry = new ComponentRegistry();
  const settings = registry.get("harness.fixture")!.spec.harnessSettings!;
  assert.deepEqual(settings, { integration: "auto", protocol: "cli" });
  assert.equal(selectIntegration("fixture", settings, probes, digest, {}).descriptor.integrationId, "fixture.cli");
  const automatic = { ...settings, protocol: "auto" } as const;
  assert.equal(selectIntegration("fixture", automatic, probes, digest, {}).descriptor.integrationId, "fixture.acp");
  assert.equal(selectIntegration("fixture", automatic, { "fixture.cli": available }, digest, {}).descriptor.integrationId, "fixture.cli");
  assert.equal(selectIntegration("claude", automatic, probes, digest, {}).descriptor.integrationId, "claude.cli");
  assert.throws(() => selectIntegration("claude", automatic, probes, digest, { DEVSTUDIO_HARNESS_PROTOCOL: "claude:acp" }), /not verified/);
});
