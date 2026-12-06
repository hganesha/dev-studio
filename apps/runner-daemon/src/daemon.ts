#!/usr/bin/env -S npx tsx
/**
 * Runner daemon (§19). Runs on any machine that should host agent executions: discovers the host's
 * platform, installed toolchains, container runtime and capacity, registers with the control plane,
 * heartbeats, and drains gracefully on SIGTERM/SIGINT.
 *
 *   npx tsx apps/runner-daemon/src/daemon.ts --api https://controller.example.com/api --pool build-farm --id builder-07
 *
 * Use --jobs --runtime native|docker to execute authenticated jobs. Use --once for inventory registration.
 */
import { readRunnerToken, runnerApi } from "./enrollment.ts";
import { workerPlatform } from "../../../packages/common/platform.ts";
import { hostname } from "node:os";
import { ComponentRegistry } from "../../../packages/environment-factory/component-registry.ts";
import { discoverLocalRunner } from "../../../packages/environment-factory/runner-registry.ts";
import { RunnerWorker, pollJobs } from "./worker.ts";
import { run } from "../../../packages/common/fsutil.ts";

const flags: Record<string, string> = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith("--")) { const [k, v] = argv[i].slice(2).split("="); flags[k] = v ?? (argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true"); }
const tokenFile = flags["token-file"];
const token = process.env.DEVSTUDIO_TOKEN;
delete process.env.DEVSTUDIO_TOKEN;
delete process.env.DEVSTUDIO_CLOUD_STORE_FILE;
const API = runnerApi(flags.api ?? process.env.DEVSTUDIO_API ?? "http://localhost:8080/api", !!(tokenFile || token || flags.jobs));
const log = (...a: unknown[]) => console.log(new Date().toISOString(), "[runner-daemon]", ...a);

async function post(path: string, body: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const credential = tokenFile ? readRunnerToken(tokenFile) : token;
  if (credential) headers.authorization = `Bearer ${credential}`;
  const r = await fetch(API + path, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(path.endsWith("/objects") ? 125_000 : 10_000), redirect: "error" });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error ?? `HTTP ${r.status}`), { status: r.status });
  return j;
}

async function main() {
  if (tokenFile && token) throw new Error("choose a single runner credential source");
  if (tokenFile) readRunnerToken(tokenFile);
  if (flags.jobs && !tokenFile && !token) throw new Error("--jobs requires a runner-scoped DEVSTUDIO_TOKEN or --token-file");
  const details = await run("docker", ["info", "--format", "{{.OSType}} {{.Architecture}} {{.NCPU}} {{.MemTotal}}"], { timeoutMs: 5000 });
  const [dockerOs, dockerArch, dockerCpu, dockerMem] = details.stdout.trim().split(" ");
  const dockerPlatform = workerPlatform(dockerOs, dockerArch);
  const docker = details.code === 0 && dockerPlatform?.os === "linux";
  const discovered = await discoverLocalRunner(new ComponentRegistry());
  const jobRuntime = flags.jobs ? flags.runtime ?? "native" : undefined;
  if (jobRuntime && jobRuntime !== "native" && jobRuntime !== "docker") throw new Error("--runtime must be native or docker");
  if (jobRuntime === "docker" && !docker) throw new Error("Docker runtime requested but unavailable");
  const jobPlatform = jobRuntime === "docker" ? dockerPlatform! : discovered.platform;
  const reg = {
    ...discovered,
    ...(process.env.DEVSTUDIO_IMAGE_PUBLIC_KEY && { managedImages: true }),
    platform: jobPlatform,
    hardwareCapabilities: jobRuntime === "docker" ? [] : discovered.hardwareCapabilities,
    // The host inventory says nothing about the binaries inside a job-specific image.
    integrationProbes: jobRuntime === "docker" ? undefined : discovered.integrationProbes,
    ...(jobRuntime ? { jobTransport: "pull-v1", runtimes: [jobRuntime] } : {}),
    ...(jobRuntime === "docker" ? { capacity: { cpu: Number(dockerCpu) || discovered.capacity.cpu, memoryGB: Math.floor(Number(dockerMem) / 1024 ** 3) || discovered.capacity.memoryGB, diskGB: discovered.capacity.diskGB } } : {}),
    runnerId: flags.id ?? `daemon-${hostname()}`,
    poolId: flags.pool ?? "daemon",
    securityProfiles: flags.security ? flags.security.split(",") : discovered.securityProfiles,
    networkProfiles: flags.network ? flags.network.split(",") : jobRuntime === "docker" ? ["restricted", "approved-registry", "approved-model-endpoints"] : discovered.networkProfiles,
    installedComponents: jobRuntime === "docker" ? [] : discovered.installedComponents,
  };
  log(`discovered ${reg.platform.os}-${reg.platform.architecture}, runtimes=[${reg.runtimes}], ${reg.installedComponents.length} components, ${reg.capacity.cpu} vCPU / ${reg.capacity.memoryGB} GB`);
  if (flags.once) { console.log(JSON.stringify(reg, null, 2)); if (flags["dry-run"]) return; }

  let interval = 10;
  const register = async () => { const r = await post("/runners/register", reg); interval = r.heartbeatSeconds ?? 10; log(`registered as ${reg.runnerId} with ${API}`); };
  for (let attempt = 0; ; attempt++) {
    try { await register(); break; } catch (e: any) { const wait = Math.min(30, 2 ** attempt); log(`registration failed (${e.cause?.code ?? e.message}); retrying in ${wait}s`); await new Promise((r) => setTimeout(r, wait * 1000)); }
  }
  if (flags.once) return;
  const stop = new AbortController();
  const jobs = jobRuntime ? pollJobs(new RunnerWorker(reg.runnerId, jobRuntime as "native" | "docker"), reg.runnerId, post, stop.signal) : undefined;

  let status: "ready" | "draining" = "ready";
  const timer = setInterval(async () => {
    try { await post(`/runners/${reg.runnerId}/heartbeat`, { status }); }
    catch (e: any) { if (e.status === 404) await register().catch(() => {}); else log(`heartbeat failed: ${e.cause?.code ?? e.message}`); }
  }, interval * 1000);

  const shutdown = async (sig: string) => {
    log(`${sig}: draining`); status = "draining"; clearInterval(timer);
    stop.abort();
    await post(`/runners/${reg.runnerId}/heartbeat`, { status: "draining" }).catch(() => {});
    await post(`/runners/${reg.runnerId}/heartbeat`, { status: "offline" }).catch(() => {});
    await jobs;
    log("offline"); process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}
main().catch((e) => { console.error(e); process.exit(1); });
