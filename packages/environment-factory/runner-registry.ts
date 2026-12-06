import { qualifyWindowsWorker } from "../../adapters/runtime-native/windows.ts";
import { appleInventory } from "./apple-worker.ts";
import { nativePlatform } from "../common/platform.ts";
import os from "node:os";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { discoverHarnessCommand } from "../../adapters/harness-common/credentials.ts";
import YAML from "yaml";
import { ROOT, run } from "../common/fsutil.ts";
import { probeInstalledIntegrations } from "../runner-transport/integration-probes.ts";
import { nowIso } from "../common/canonical.ts";
import type { RunnerRegistration, ComponentRef, Platform } from "../contracts/index.ts";
import type { ComponentRegistry } from "./component-registry.ts";

/** Runner daemon local discovery (§20.1 registration + resource inventory). Probes the real host. */
export async function discoverLocalRunner(registry: ComponentRegistry): Promise<RunnerRegistration> {
  const platform: Platform = nativePlatform();
  const installed: ComponentRef[] = [];
  if (platform.os === "windows") await qualifyWindowsWorker();
  const probes = registry.list().filter((c) => c.spec.bindings.native && c.metadata.category !== "os" && c.metadata.id !== "harness.fixture");
  await Promise.all(probes.map(async (c) => {
    const nat = c.spec.bindings.native!;
    const args = ["--noprofile", "--norc", "-c", `${nat.probe} 2>&1`];
    if (platform.os === "windows" && !c.spec.platforms.includes("windows-" + platform.architecture)) return;
    if (platform.os !== "windows" && c.metadata.id === "runtime.dotnet-framework") return;
    const [binary, ...argv] = nat.probe.split(/\s+/);
    const r = platform.os === "windows"
      ? await discoverHarnessCommand(binary, argv)
      : c.metadata.category === "harness" ? await discoverHarnessCommand("bash", args) : await run("bash", args, { timeoutMs: 8000 });
    if (r.code !== 0 || /not found|No such file/i.test(r.stdout)) return;
    const m = nat.versionRegex ? r.stdout.match(new RegExp(nat.versionRegex)) : r.stdout.match(/(\d+\.\d+(?:\.\d+)?)/);
    if (platform.os === "windows" && nat.versionRegex && !m) return;
    installed.push({ componentId: c.metadata.id, version: m?.[1] ?? c.spec.versions.at(-1)! });
  }));
  if (platform.os === "linux") {
    const rel = await run("bash", ["-lc", "grep -E '^(ID|VERSION_ID)=' /etc/os-release"], {});
    const id = rel.stdout.match(/ID=(\w+)/)?.[1], ver = rel.stdout.match(/VERSION_ID="?([\d.]+)/)?.[1];
    if (id === "ubuntu" || id === "debian") installed.push({ componentId: `os.${id}`, version: ver ?? "0" });
  }
  // the fixture harness only needs node — always available where the control plane runs
  installed.push({ componentId: "harness.fixture", version: "1.0.0" });
  const apple = platform.os === "darwin" && installed.some(c => c.componentId === "build.xcode") ? await appleInventory() : undefined;
  return {
    runnerId: `local-${os.hostname().slice(0, 12)}`,
    poolId: "local",
    platform, runtimes: ["native"],
    integrationProbes: await probeInstalledIntegrations(installed),
    installedComponents: installed.sort((a, b) => a.componentId.localeCompare(b.componentId)),
    cachedImages: [],
    capacity: { cpu: os.cpus().length, memoryGB: Math.round(os.totalmem() / 1024 ** 3), diskGB: 50, ...(apple && { iosSimulators: apple.iosSimulators }) },
    hardwareCapabilities: apple?.hardware ?? [],
    securityProfiles: ["standard"],
    // native processes cannot enforce a restricted egress network; only Docker can
    networkProfiles: ["approved-registry", "approved-model-endpoints", "open"],
    status: "ready",
    costPerHour: 0,
    provisioningSeconds: 2,
    lastHeartbeat: nowIso(),
    reserved: { cpu: 0, memoryGB: 0 },
  };
}

/** Declared enterprise pools (planning inventory only). */
export function declaredRunners(): RunnerRegistration[] {
  const pools = YAML.parse(readFileSync(resolve(ROOT, "registries/runtime-bindings/pools.yaml"), "utf8")) as any[];
  return pools.flatMap((p) => Array.from({ length: p.count }, (_, i) => ({
    runnerId: `${p.poolId}-${String(i + 1).padStart(2, "0")}`,
    poolId: p.poolId,
    platform: p.platform,
    runtimes: [p.runtime],
    installedComponents: (p.installed ?? []).map((s: string) => { const [componentId, version] = s.split("@"); return { componentId, version }; }),
    cachedImages: p.cachedImages ?? [],
    capacity: p.capacity,
    hardwareCapabilities: p.hardware ?? [],
    securityProfiles: p.securityProfiles,
    networkProfiles: p.networkProfiles,
    status: "ready" as const,
    declaredOnly: true,
    costPerHour: p.costPerHour,
    provisioningSeconds: p.provisioningSeconds,
    reserved: { cpu: 0, memoryGB: 0 },
  })));
}
