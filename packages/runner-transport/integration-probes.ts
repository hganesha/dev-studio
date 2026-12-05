import type { ComponentRef, HarnessId, RunnerRegistration, RuntimeHandle } from "../contracts/index.ts";
import type { HarnessRegistry } from "../../adapters/harness-common/registry.ts";
import { probeFixtureAcp } from "../../adapters/harness-acp/adapter.ts";
import { codexSupportsAppServer } from "../../adapters/harness-codex/index.ts";
import { nowIso } from "../common/canonical.ts";
import { discoverHarnessCommand } from "../../adapters/harness-common/credentials.ts";
import { runtimeCommand } from "../verification-engine/runtime.ts";

type IntegrationProbes = NonNullable<RunnerRegistration["integrationProbes"]>;
const cliModes = { fixture: "fixture.cli", codex: "codex.exec", claude: "claude.cli", pi: "pi.cli", opencode: "opencode.cli" } as const;

async function probeModes(harness: HarnessId, available: boolean, version?: string, runtime?: RuntimeHandle): Promise<IntegrationProbes> {
  const id = cliModes[harness];
  const probes: IntegrationProbes = { [id]: { ok: available, at: nowIso(), version,
    detail: available ? "executable found" : "executable unavailable in this runtime" } };
  if (harness === "codex") {
    const eligible = available && codexSupportsAppServer(version);
    const help = eligible && (runtime ? await runtimeCommand(runtime, "codex app-server --help", 8000)
      : await discoverHarnessCommand("codex", ["app-server", "--help"]));
    const ok = !!help && help.code === 0;
    probes["codex.app-server"] = { ok, at: nowIso(), version, detail: ok ? "app-server command available"
      : eligible ? "app-server command unavailable" : "Codex App Server requires Codex 0.171 or newer" };
  } else if (harness === "fixture") {
    probes["fixture.acp"] = await probeFixtureAcp(runtime);
  }
  return probes;
}

/** Probe on the executing machine. Container capabilities come from the provisioned image. */
export async function probeHarnessIntegrations(registry: HarnessRegistry, harness: HarnessId, runtime?: RuntimeHandle): Promise<IntegrationProbes> {
  if (!Object.hasOwn(cliModes, harness)) throw new Error("unknown runner harness");
  if (runtime?.runtime === "docker") {
    if (harness === "fixture") return probeModes(harness, false, undefined, runtime);
    const binary = await runtimeCommand(runtime, harness + " --version", 8000);
    return probeModes(harness, binary.code === 0, binary.stdout.match(/\d+\.\d+\.\d+/)?.[0], runtime);
  }
  const caps = await registry[harness].discover(true);
  return probeModes(harness, caps.available, caps.version, runtime);
}

/** Registration has already run each component's version probe. Check mode-specific commands separately. */
export async function probeInstalledIntegrations(installed: ComponentRef[]): Promise<IntegrationProbes> {
  const probes = await Promise.all((Object.keys(cliModes) as HarnessId[]).map(harness => {
    const component = installed.find(entry => entry.componentId === "harness." + harness);
    return probeModes(harness, !!component, component?.version);
  }));
  return Object.assign({}, ...probes);
}
