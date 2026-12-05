import { integrationLabels, type CodingHarnessAdapter, type ExecutionAttempt, type HarnessCapabilities, type HarnessId,
  type HarnessIntegrationId, type HarnessSettings, type LaunchDescriptor, type RunnerRegistration, type RuntimeHandle } from "../../packages/contracts/index.ts";
import { codexAdapter } from "../harness-codex/index.ts";
import { claudeAdapter } from "../harness-claude/index.ts";
import { opencodeAdapter } from "../harness-opencode/index.ts";
import { piAdapter } from "../harness-pi/index.ts";
import { fixtureAdapter } from "../harness-fixture/index.ts";
import { fixtureAcpAdapter } from "../harness-acp/adapter.ts";

export type RegisteredHarness = CodingHarnessAdapter & {
  authStatus(runtime?: RuntimeHandle): { ok: boolean; detail: string };
  discover(force?: boolean): Promise<HarnessCapabilities>;
};
export type HarnessRegistry = Record<HarnessId, RegisteredHarness>;

export function createHarnessRegistry(): HarnessRegistry {
  return { codex: codexAdapter(), claude: claudeAdapter(), opencode: opencodeAdapter(), pi: piAdapter(), fixture: fixtureAdapter() };
}

export function resolveHarnessAdapter(registry: HarnessRegistry, harness: HarnessId, id: HarnessIntegrationId): RegisteredHarness {
  if (!id.startsWith(harness + ".")) throw new Error(`Integration ${id} does not belong to ${harness}`);
  switch (id) {
    case "fixture.acp": return fixtureAcpAdapter();
    case "codex.app-server":
    case "codex.exec": {
      const codex = registry.codex;
      if ("forIntegration" in codex && typeof codex.forIntegration === "function") return codex.forIntegration(id);
      throw new Error(`Codex adapter cannot provide ${id}`);
    }
    case "fixture.cli":
    case "pi.cli":
    case "opencode.cli":
    case "claude.cli": return registry[harness];
    default: throw new Error(`Integration ${id} has no Studio adapter installed`);
  }
}

function override(value: string | undefined, harness: HarnessId) {
  const setting = (value ?? "").split(",").map(entry => entry.trim().split(":")).filter(([name]) => name === harness);
  if (!setting.length) return undefined;
  if (setting.length > 1 || setting[0].length !== 2 || !setting[0][1]) throw new Error(`Invalid integration override for ${harness}`);
  return setting[0][1];
}

/** Resolve once against the executing runtime. A worker may reject this choice, but cannot substitute another mode. */
export function integrationChoice(harness: HarnessId, settings: HarnessSettings | undefined,
    probes: NonNullable<RunnerRegistration["integrationProbes"]>, env: NodeJS.ProcessEnv = process.env) {
  const forced = override(env.DEVSTUDIO_HARNESS_INTEGRATION, harness);
  const value = forced ?? settings?.integration ?? "auto";
  const requested = value === "auto" || !forced || value.includes(".") ? value : `${harness}.${value}`;
  const protocol = override(env.DEVSTUDIO_HARNESS_PROTOCOL, harness) ?? settings?.protocol ?? "cli";
  if (!["cli", "acp", "auto"].includes(protocol)) throw new Error(`Unknown protocol ${protocol} for ${harness}`);

  let id: HarnessIntegrationId;
  let required = false;
  let reason: string;
  if (requested !== "auto") {
    if (!Object.hasOwn(integrationLabels, requested) || !requested.startsWith(harness + ".")) {
      throw new Error(`Unknown integration ${requested} for ${harness}`);
    }
    id = requested as HarnessIntegrationId;
    required = true;
    reason = forced ? "Operator integration override" : "Required by harness settings";
  } else if (protocol === "acp" || (protocol === "auto" && harness === "fixture" && probes["fixture.acp"]?.ok)) {
    if (harness !== "fixture") throw new Error(`ACP is not verified for ${harness}`);
    id = "fixture.acp";
    required = protocol === "acp";
    reason = required ? "Required by ACP protocol setting" : "Verified ACP agent answered initialize";
  } else if (harness === "codex") {
    id = probes["codex.app-server"]?.ok ? "codex.app-server" : "codex.exec";
    reason = id === "codex.app-server" ? "Runner supports Codex App Server" : "Using Codex exec on this runner";
  } else {
    id = `${harness}.cli`;
    reason = "Default CLI integration";
  }
  const probe = probes[id];
  const integration: NonNullable<ExecutionAttempt["integration"]> = {
    id, requested: required ? id : "auto", reason: probe?.ok ? reason : probe?.detail ?? `${id} unavailable on this runner`,
    binaryVersion: probe?.version,
  };
  return { integration, available: !!probe?.ok };
}

export function selectIntegration(harness: HarnessId, settings: HarnessSettings | undefined,
    probes: NonNullable<RunnerRegistration["integrationProbes"]>, contextDigest: string, env: NodeJS.ProcessEnv = process.env) {
  const choice = integrationChoice(harness, settings, probes, env);
  const { id, requested, binaryVersion } = choice.integration;
  const descriptor: LaunchDescriptor = Object.freeze({
    v: 1, harness, integrationId: id, requirement: requested === "auto" ? "auto" : "required",
    ...(binaryVersion && { expectedVersion: binaryVersion }), contextDigest,
  });
  return { descriptor, ...choice };
}
