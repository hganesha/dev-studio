import { harnessRedactor, releaseHarnessCredentials } from "../harness-common/credentials.ts";
import { workerPlatform } from "../../packages/common/platform.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type { RuntimeAdapter, ProvisionOptions, RuntimeCapabilities, PhysicalRuntimePlan, RuntimeHandle, ExecutionPolicy, EnforcementReport, HydrationBundle, HydrationResult, LaunchSpec, ProcessHandle, RuntimeStatus, CheckpointRef } from "../../packages/contracts/index.ts";
import { provisionServices, removeRuntimeResources, runWithContainerEnv, verifyServiceNetwork } from "./services.ts";
import { provisionModelProxy, verifyModelProxy, type BrokeredModelRoute } from "./egress.ts";
import { newId } from "../../packages/common/canonical.ts";
import { run } from "../../packages/common/fsutil.ts";
import type { ArtifactStore } from "../../packages/artifact-store/cas.ts";

/**
 * model-broker: the proxy route for a run the physical plan brokers. The provider's key header and the connection's origin come
 * from the grant; the grant must name the plan's connection, so a plan never runs with another connection's key.
 */
export function modelBrokerRoute(plan: PhysicalRuntimePlan, options?: ProvisionOptions): BrokeredModelRoute | undefined {
  const grant = options?.modelBroker;
  // a provision without model access (a verification tree for the same plan) starts no proxy, so it needs no route
  if (!options?.modelAccess) { if (grant) throw new Error("invalid model broker grant"); return undefined; }
  if (!plan.modelBroker && !grant) return undefined;
  if (!plan.modelBroker || !grant || grant.connectionId !== plan.modelBroker.connectionId) throw new Error("the model broker grant does not match the approved runtime plan");
  if (!/^[a-z0-9-]{1,64}$/.test(grant.connectionId)) throw new Error("invalid model broker grant");
  return { id: grant.connectionId, origin: grant.origin, header: grant.provider === "anthropic" ? "x-api-key" : "authorization", key: grant.key };
}

/**
 * Docker runtime adapter (RUN-03). Hard boundary: non-root user, all capabilities dropped,
 * no-new-privileges, per-attempt network, resource limits, no Docker socket, no host mounts other
 * than the private workspace. Security is enforced BEFORE repository code or the harness runs (§19).
 */
export class DockerRuntimeAdapter implements RuntimeAdapter {
  readonly kind = "docker" as const;
  private processes = new Map<string, ChildProcess>();
  constructor(private artifacts: ArtifactStore) {}
  async discover(): Promise<RuntimeCapabilities> {
    const r = await run("docker", ["info", "--format", "{{.OSType}}/{{.Architecture}}"], { timeoutMs: 5000 });
    const [os, arch] = r.stdout.trim().split("/");
    const platform = workerPlatform(os, arch);
    const ok = r.code === 0 && platform?.os === "linux";
    return { runtime: "docker", available: ok, reason: ok ? undefined : r.code ? "Docker engine not available on this host" : "Unsupported Docker worker " + r.stdout.trim(), isolation: ["container", "network-namespace", "cgroup-limits", "seccomp"], platform: platform ?? { os: "linux", architecture: "amd64" } };
  }
  async provision(plan: PhysicalRuntimePlan, workspacePath: string, options?: ProvisionOptions): Promise<RuntimeHandle> {
    if (plan.platform) {
      const worker = await this.discover();
      if (!worker.available) throw new Error(worker.reason);
      if (worker.platform.os !== plan.platform.os || worker.platform.architecture !== plan.platform.architecture) {
        throw new Error("Docker worker platform differs from the approved target");
      }
    }
    const runtimeId = newId("CTR").toLowerCase();
    const net = `devstudio-${runtimeId}`;
    const readOnlySource = options?.readOnlySource;
    const state = join(workspacePath, ".devstudio");
    mkdirSync(join(state, "home"), { recursive: true });
    mkdirSync(join(state, "tmp"), { recursive: true });
    const mounts = ["-v", `${workspacePath}:/workspace${readOnlySource ? ":ro" : ""}`];
    if (readOnlySource) mounts.push("-v", `${state}:/workspace/.devstudio`);
    // Match bind-mount ownership on Linux. Docker Desktop maps macOS host directory permissions separately.
    const uid = process.platform === "linux" && process.getuid?.() ? process.getuid() : 10001;
    const gid = process.platform === "linux" && process.getgid?.() ? process.getgid() : 10001;
    const image = options?.imageId ?? `devstudio/env:${plan.imageKey.slice(7, 19)}`;
    const inspect = () => run("docker", ["image", "inspect", "--format", "{{.Id}} {{.Os}}/{{.Architecture}}", image]);
    let imageInfo = await inspect();
    if (imageInfo.code) {
      if (options?.imageId) throw new Error(`locked Docker image unavailable: ${options.imageId}`);
      const df = plan.artifacts.find(a => a.kind === "dockerfile");
      if (!df) throw new Error("Docker runtime plan has no image recipe");
      const b = await run("docker", ["build", ...(plan.platform ? ["--platform", plan.platform.os + "/" + plan.platform.architecture] : []), "-t", image, "-"], { input: df.content, timeoutMs: 30 * 60_000 });
      if (b.code !== 0) throw new Error(`image build failed: ${b.stderr.slice(-500)}`);
      imageInfo = await inspect();
    }
    const [imageId, imagePlatform] = imageInfo.stdout.trim().split(" ");
    if (plan.platform && !imageInfo.code && imagePlatform !== plan.platform.os + "/" + plan.platform.architecture) {
      throw new Error("Docker image platform differs from the approved target");
    }
    if (imageInfo.code || !/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error("cannot identify provisioned Docker image");
    const network = await run("docker", ["network", "create", "--internal", net]);
    if (network.code) throw new Error(`network creation failed: ${network.stderr}`);
    try {
      const services = await provisionServices(plan.serviceSpecs ?? [], runtimeId, net, options?.serviceImageIds);
      const broker = modelBrokerRoute(plan, options); // model-broker
      const modelProxy = options?.modelAccess ? await provisionModelProxy(runtimeId, net, plan.modelHosts ?? [], broker ? [broker] : []) : undefined;
      if (modelProxy) {
        services.env.HTTPS_PROXY = modelProxy.url;
        services.env.HTTP_PROXY = modelProxy.url;
        // model-broker: the harness calls the broker route directly; through HTTP_PROXY it would arrive in absolute form and be refused
        services.env.NO_PROXY = ["localhost", "127.0.0.1", ...services.bindings.map(binding => binding.endpoint.split(":")[0]), ...(broker ? [modelProxy.proxy] : [])].join(",");
      }
      const modelBroker = broker && modelProxy?.brokered[broker.id]
        ? { connectionId: options!.modelBroker!.connectionId, provider: options!.modelBroker!.provider, baseUrl: modelProxy.brokered[broker.id] } : undefined;
      if (broker && !modelBroker) throw new Error("the model proxy has no route for the bound model connection");
      const r = await runWithContainerEnv(["-d", "--name", runtimeId, "--network", net, "--user", `${uid}:${gid}`,
        "--env", "CI=1", "--env", "HOME=/workspace/.devstudio/home", "--env", "TMPDIR=/workspace/.devstudio/tmp", "--env", "GIT_ALLOW_PROTOCOL=",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--pids-limit", "2048",
        "--cpus", String(plan.resources.cpu), "--memory", `${plan.resources.memoryGB}g`, ...mounts,
        "-w", "/workspace", "--entrypoint", "sleep"], imageId, ["infinity"], services.env);
      if (r.code !== 0) throw new Error(`container start failed: ${r.stderr}`);
      await verifyServiceNetwork(runtimeId, services.bindings);
      if (modelProxy) await verifyModelProxy(runtimeId, modelProxy.proxy);
      return { runtimeId, runtime: "docker", workspacePath, readOnlySource, imageId,
        serviceImageIds: services.images, bindings: services.bindings, env: { DEVSTUDIO_NETWORK: net, ...(modelProxy ? { DEVSTUDIO_MODEL_PROXY: modelProxy.url } : {}) },
        ...(modelBroker && { modelBroker }) };
    } catch (error) {
      await removeRuntimeResources(runtimeId);
      throw error;
    }
  }
  async enforce(rt: RuntimeHandle, policy: ExecutionPolicy): Promise<EnforcementReport> {
    if (rt.env.DEVSTUDIO_MODEL_PROXY && policy.network !== "approved-model-endpoints") throw new Error("model proxy is not allowed by runtime policy");
    const i = await run("docker", ["inspect", rt.runtimeId, "--format", "{{.HostConfig.Privileged}} {{.HostConfig.CapDrop}} {{.Config.User}}"]);
    const [priv] = i.stdout.trim().split(" ");
    if (i.code || priv !== "false") throw new Error("container unexpectedly privileged — refusing to continue");
    return { enforced: ["non-root user", "capabilities dropped", "no-new-privileges", rt.env.DEVSTUDIO_MODEL_PROXY ? "internal network with allowlisted HTTPS model proxy" : "internal network",
      ...(rt.modelBroker ? [`model requests signed by Studio's model proxy with connection ${rt.modelBroker.connectionId}`] : []), `cpu ${policy.cpu} / mem ${policy.memoryGB}g`, "no docker socket", rt.readOnlySource ? "read-only workspace with writable report directory" : "single workspace mount"], unsupported: [], boundary: "container" };
  }
  async hydrate(rt: RuntimeHandle, bundle: HydrationBundle): Promise<HydrationResult> {
    const files = { "context.json": JSON.stringify(bundle.contextBundle), ...bundle.instructionFiles };
    for (const [name, content] of Object.entries(files)) {
      const write = await run("docker", ["exec", "-i", rt.runtimeId, "sh", "-c", 'cat > "$1"', "sh", `/workspace/.devstudio/${name}`], { input: content });
      if (write.code) throw new Error(write.stderr);
    }
    return { files: Object.keys(files).map(name => `.devstudio/${name}`) };
  }
  async launch(rt: RuntimeHandle, spec: LaunchSpec, onLine: (s: "stdout" | "stderr", l: string) => void, onExit: (c: number | null) => void): Promise<ProcessHandle> {
    const envArgs = Object.keys(spec.env).flatMap(key => ["-e", key]);
    const child = spawn("docker", ["exec", "-i", ...envArgs, "-w", "/workspace", rt.runtimeId, spec.command, ...spec.args], { env: { ...process.env, ...spec.env } });
    this.processes.set(rt.runtimeId, child);
    const redact = harnessRedactor(rt);
    const pipe = (stream: NodeJS.ReadableStream | null, name: "stdout" | "stderr") => {
      let buffer = "";
      stream?.setEncoding("utf8");
      stream?.on("data", chunk => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\n")) !== -1) {
          onLine(name, redact(buffer.slice(0, index)));
          buffer = buffer.slice(index + 1);
        }
      });
      stream?.on("end", () => { if (buffer) onLine(name, redact(buffer)); });
    };
    pipe(child.stdout, "stdout");
    pipe(child.stderr, "stderr");
    if (!spec.keepStdinOpen) child.stdin.end(spec.stdin);
    else if (spec.stdin !== undefined) child.stdin.write(spec.stdin);
    child.stdin.on("error", () => {});
    child.on("error", e => onLine("stderr", e.message));
    child.on("close", code => { this.processes.delete(rt.runtimeId); onExit(code); });
    return { pid: child.pid ?? -1, runtimeId: rt.runtimeId };
  }
  async writeInput(rt: RuntimeHandle, text: string | null) {
    const stdin = this.processes.get(rt.runtimeId)?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) throw new Error("runtime input stream is closed");
    if (text === null) { stdin.end(); return; }
    await new Promise<void>((resolve, reject) => stdin.write(text, error => error ? reject(error) : resolve()));
  }
  async inspect(rt: RuntimeHandle): Promise<RuntimeStatus> { const r = await run("docker", ["inspect", "-f", "{{.State.Running}}", rt.runtimeId]); return { alive: r.stdout.trim() === "true", detail: r.stdout.trim() || r.stderr }; }
  async checkpoint(rt: RuntimeHandle): Promise<CheckpointRef> {
    const r = await run("git", ["diff", "--binary", "HEAD"], { cwd: rt.workspacePath });
    return { checkpointId: newId("CKPT"), artifact: this.artifacts.put(r.stdout, "text/x-diff") };
  }
  async terminate(rt: RuntimeHandle): Promise<void> { await run("docker", ["rm", "-f", rt.runtimeId]); }
  async release(rt: RuntimeHandle): Promise<void> { releaseHarnessCredentials(rt); await removeRuntimeResources(rt.runtimeId); }
}
