import { checkSidecars, pinnedImage, restricted, sidecars, type Sidecars } from "./services.ts";
import { streamKubectl, type InputChannel, type StreamExec } from "./stream.ts";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ArtifactStore } from "../../packages/artifact-store/cas.ts";
import { newId, sha256 } from "../../packages/common/canonical.ts";
import { checkedGit, type ExecResult } from "../../packages/common/fsutil.ts";
import type { ExecutionPolicy, HydrationBundle, LaunchSpec, PhysicalRuntimePlan, ProvisionOptions, RuntimeAdapter, RuntimeHandle, RuntimeService } from "../../packages/contracts/index.ts";
import { checkPatch, exportWorkspace } from "../../packages/runner-transport/workspace.ts";

export interface KubernetesBatchConfig {
  context: string;
  namespace: string;
  commit: string;
  image: string;
  architecture: "amd64" | "arm64";
  deadlineSeconds: number;
  networkPolicyQualified: true;
  services?: RuntimeService[];
  interactive?: boolean;
}
export type Kubectl = (args: string[], input: string | undefined, timeoutMs: number) => Promise<ExecResult>;
const kubectl: Kubectl = (args, input, timeout) => new Promise(resolve => {
  const child = execFile("kubectl", args, { timeout, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
    resolve({ code: error ? typeof error.code === "number" ? error.code : 127 : 0, stdout, stderr });
  });
  child.stdin?.on("error", () => {}); // process exit and transfer digests decide success
  child.stdin?.end(input);
});
const label = "devstudio.io/attempt";
const podContainer = "batch";
type Session = {
  id: string; uid: string; pod: string; podUid: string; head: string;
  services: Sidecars; channel?: InputChannel;
  limits: Record<string, string>; ready: boolean; launched: boolean; busy: boolean; closed?: boolean;
};

function validate(config: KubernetesBatchConfig) {
  if (!config || config.networkPolicyQualified !== true || !["amd64", "arm64"].includes(config.architecture) ||
      typeof config.context !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,199}$/.test(config.context) ||
      typeof config.namespace !== "string" || !/^studio-[a-z0-9][a-z0-9-]{0,54}[a-z0-9]$/.test(config.namespace) ||
      typeof config.commit !== "string" || !/^[a-f0-9]{40}$/.test(config.commit) ||
      typeof config.image !== "string" || !pinnedImage.test(config.image) ||
      config.interactive !== undefined && typeof config.interactive !== "boolean" || !Number.isInteger(config.deadlineSeconds) ||
      config.deadlineSeconds < 60 || config.deadlineSeconds > 3600) {
    throw new Error("A qualified namespace, explicit context, pinned image digest and a 60–3600 second deadline are required");
  }
}

function job(config: KubernetesBatchConfig, id: string, limits: Record<string, string>, services: Sidecars) {
  const labels = { [label]: id };
  return {
    apiVersion: "batch/v1", kind: "Job", metadata: { namespace: config.namespace, name: id, labels },
    spec: { backoffLimit: 0, parallelism: 1, completions: 1, activeDeadlineSeconds: config.deadlineSeconds,
      ttlSecondsAfterFinished: 300,
      template: { metadata: { labels }, spec: {
        restartPolicy: "Never", automountServiceAccountToken: false, enableServiceLinks: false, terminationGracePeriodSeconds: 5,
        nodeSelector: { "kubernetes.io/os": "linux", "kubernetes.io/arch": config.architecture },
        securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, seccompProfile: { type: "RuntimeDefault" } },
        volumes: [{ name: "workspace", emptyDir: { sizeLimit: limits["ephemeral-storage"] } }, { name: "tmp", emptyDir: {} },
          ...services.containers.map(({ name }) => ({ name, emptyDir: { sizeLimit: "1Gi" } }))],
        containers: [{ name: podContainer, image: config.image, imagePullPolicy: "Always", workingDir: "/workspace",
          command: ["sh", "-c", "exec sleep " + config.deadlineSeconds],
          env: [{ name: "HOME", value: "/tmp/home" }, { name: "GIT_ALLOW_PROTOCOL", value: "" }, { name: "CI", value: "1" },
            ...Object.entries(services.env).map(([name, value]) => ({ name, value }))],
          resources: { requests: limits, limits },
          securityContext: restricted,
          volumeMounts: [{ name: "workspace", mountPath: "/workspace" }, { name: "tmp", mountPath: "/tmp" }],
        }, ...services.containers],
      } },
    },
  };
}

/** Explicit batch execution only. The normal scheduler does not advertise this as an interactive worker. */
export class KubernetesBatchAdapter implements RuntimeAdapter {
  readonly kind = "kubernetes" as const;
  private sessions = new Map<RuntimeHandle, Session>();

  constructor(private config: KubernetesBatchConfig, private artifacts: ArtifactStore, private cli: Kubectl = kubectl,
    private stream: StreamExec = streamKubectl) {
    validate(config);
    this.config = structuredClone(config);
  }

  private call(args: string[], input?: string, timeout = 30_000) {
    return this.cli(["--context", this.config.context, "--namespace", this.config.namespace, ...args], input, timeout);
  }

  private async json(args: string[], input?: string) {
    const result = await this.call([...args, "-o", "json"], input);
    if (result.code) throw new Error("Kubernetes " + args[0] + " failed for " + args[1]);
    return JSON.parse(result.stdout);
  }

  private async guardNetwork() {
    const ns = await this.json(["get", "namespace", this.config.namespace]);
    const policies = await this.json(["get", "networkpolicies.networking.k8s.io"]);
    const only = policies.items?.length === 1 && policies.items[0].spec;
    if (ns.metadata?.labels?.["pod-security.kubernetes.io/enforce"] !== "restricted" || !only ||
        !only.podSelector || Object.keys(only.podSelector).length || only.ingress?.length || only.egress?.length ||
        !only.policyTypes?.includes("Ingress") || !only.policyTypes.includes("Egress")) {
      throw new Error("Kubernetes batch needs restricted admission and a sole namespace-wide deny-all policy");
    }
  }

  async discover() {
    let reason: string | undefined;
    try { await this.guardNetwork(); } catch (error) { reason = (error as Error).message; }
    return { runtime: this.kind, available: !reason, reason, isolation: ["batch", "pod", "deny-all"],
      platform: { os: "linux" as const, architecture: this.config.architecture } };
  }

  private async pod(session: Session, initial = false) {
    const result = await this.json(["get", "pods", "-l", label + "=" + session.id]);
    if (initial && result.items?.length === 0) return false;
    const pod = result.items?.length === 1 && result.items[0];
    const meta = pod?.metadata;
    if (!meta?.uid || !meta.name || meta.deletionTimestamp || session.podUid && session.podUid !== meta.uid ||
        !meta.ownerReferences?.some((o: any) => o.controller && o.kind === "Job" && o.uid === session.uid && o.name === session.id)) {
      throw new Error("Kubernetes batch pod lost or replaced");
    }
    session.podUid = meta.uid;
    session.pod = meta.name;
    const phase = pod.status?.phase;
    const statuses: any[] = pod.status?.containerStatuses ?? [];
    if (initial && (phase === "Pending" || !phase || phase === "Running" &&
        (statuses.length < 1 + session.services.containers.length || statuses.some(entry => !entry.ready)))) return false;
    const spec = pod.spec, security = spec?.securityContext, c = spec?.containers?.[0], privileges = c?.securityContext;
    const status = statuses.find(entry => entry.name === podContainer);
    const expectedEnv = { HOME: "/tmp/home", GIT_ALLOW_PROTOCOL: "", CI: "1", ...session.services.env } as Record<string, string>;
    const digest = this.config.image.split("@")[1];
    if (phase !== "Running" || !status?.ready || status.restartCount !== 0 || status.name !== podContainer ||
        !(status.imageID === digest || status.imageID?.endsWith("@" + digest)) ||
        spec.containers?.length !== 1 + session.services.containers.length || !checkSidecars(session.services, spec.containers, statuses) ||
        spec.initContainers?.length || spec.ephemeralContainers?.length ||
        spec.hostNetwork || spec.hostPID || spec.hostIPC || spec.automountServiceAccountToken !== false || spec.enableServiceLinks !== false ||
        spec.nodeSelector?.["kubernetes.io/arch"] !== this.config.architecture || spec.nodeSelector?.["kubernetes.io/os"] !== "linux" ||
        spec.volumes?.length !== 2 + session.services.containers.length || spec.volumes.some((v: any) => !v.emptyDir) ||
        !security?.runAsNonRoot || security.runAsUser !== 10001 || security.seccompProfile?.type !== "RuntimeDefault" ||
        c?.name !== podContainer || c.image !== this.config.image || c.envFrom?.length || c.env?.length !== Object.keys(expectedEnv).length || c.volumeMounts?.length !== 2 ||
        !c.volumeMounts.some((v: any) => v.name === "workspace" && v.mountPath === "/workspace") ||
        !c.volumeMounts.some((v: any) => v.name === "tmp" && v.mountPath === "/tmp") ||
        c.env.some((v: any) => v.valueFrom || !Object.hasOwn(expectedEnv, v.name) || (v.value ?? "") !== expectedEnv[v.name]) ||
        privileges?.privileged || privileges?.allowPrivilegeEscalation !== false || !privileges.readOnlyRootFilesystem ||
        !privileges.capabilities?.drop?.includes("ALL") || privileges.capabilities.add?.length ||
        Object.entries(session.limits).some(([k, v]) => c.resources?.limits?.[k] !== v)) {
      throw new Error("Kubernetes batch pod is not running with the approved image and isolation");
    }
    return true;
  }

  private active(runtime: RuntimeHandle, requireReady = true) {
    const session = this.sessions.get(runtime);
    if (!session || session.closed || requireReady && !session.ready) throw new Error("Kubernetes batch is absent or unenforced");
    return session;
  }

  private async exec(session: Session, argv: string[], input?: string, timeout?: number) {
    await this.guardNetwork();
    await this.pod(session);
    if (session.closed) throw new Error("Kubernetes batch was cancelled");
    return this.call(["exec", ...(input !== undefined ? ["-i"] : []), session.pod, "-c", podContainer, "--", ...argv], input,
      Math.min(timeout ?? 600_000, this.config.deadlineSeconds * 1000));
  }

  async provision(plan: PhysicalRuntimePlan, workspacePath: string, options?: ProvisionOptions): Promise<RuntimeHandle> {
    const { cpu, memoryGB, diskGB, gpu } = plan.resources;
    if (plan.runtime !== this.kind || plan.platform?.os !== "linux" || plan.platform.architecture !== this.config.architecture ||
        options?.imageId !== this.config.image || plan.modelHosts?.length || plan.modelBroker ||
        options?.modelAccess || options?.modelBroker || options?.readOnlySource ||
        gpu || ![cpu, memoryGB, diskGB].every(n => Number.isSafeInteger(n) && n >= 1 && n <= 128)) {
      throw new Error("Unsupported Kubernetes batch plan, image or resources");
    }
    const services = sidecars(this.config.services, plan.serviceSpecs, options?.serviceImageIds);
    await this.guardNetwork();
    if (await checkedGit(workspacePath, "status", "--porcelain") || await checkedGit(workspacePath, "ls-tree", "HEAD", "--", ".devstudio")) {
      throw new Error("Batch requires a clean source commit without a reserved .devstudio path");
    }
    const source = await exportWorkspace(workspacePath);
    if (typeof source.bundle !== "string" || source.patch || source.head !== this.config.commit) {
      throw new Error("Kubernetes batch source differs from the pinned commit");
    }
    const id = "studio-" + randomUUID();
    const limits = { cpu: String(cpu), memory: memoryGB + "Gi", "ephemeral-storage": diskGB + "Gi" };
    const session: Session = { id, uid: "", pod: "", podUid: "", limits, services, head: source.head, ready: false, launched: false, busy: false };
    try {
      const created = await this.json(["create", "-f", "-"], JSON.stringify(job(this.config, id, limits, services)));
      if (created.metadata?.name !== id || !created.metadata.uid) throw new Error("Kubernetes did not acknowledge batch ownership");
      session.uid = created.metadata.uid;
      const deadline = Date.now() + Math.min(120_000, this.config.deadlineSeconds * 1000);
      while (!(await this.pod(session, true))) {
        if (Date.now() >= deadline) throw new Error("Kubernetes batch pod did not become ready");
        await delay(500);
      }
      for (const service of services.bindings) {
        const port = service.endpoint.split(":")[1];
        const result = await this.exec(session, ["bash", "-c", ': > "/dev/tcp/127.0.0.1/$1"', "probe", port], undefined, 5000);
        if (result.code) throw new Error("Kubernetes service failed its loopback readiness check");
      }
      const init = await this.exec(session, ["sh", "-ceu", [
        "umask 077", "mkdir /tmp/home", "base64 -d >/tmp/source.bundle",
        'echo "$1  /tmp/source.bundle" | sha256sum -c -', "git init -q",
        "GIT_ALLOW_PROTOCOL=file git fetch -q /tmp/source.bundle HEAD", 'test "$(git rev-parse FETCH_HEAD)" = "$2"',
        'git checkout -q --detach "$2"', "rm /tmp/source.bundle", "mkdir .devstudio",
      ].join("\n"), "studio", sha256(Buffer.from(source.bundle, "base64")), source.head], source.bundle);
      if (init.code) throw new Error("Kubernetes batch source import failed");
      const runtime: RuntimeHandle = { runtimeId: id, runtime: this.kind, imageId: this.config.image, workspacePath, workdir: "/workspace", env: {},
        bindings: services.bindings, serviceImageIds: services.images };
      runtime.runCommand = async (command, timeout) => this.exec(this.active(runtime), ["sh", "-c", command], undefined, timeout);
      this.sessions.set(runtime, session);
      return runtime;
    } catch (error) { await this.cleanup(session); throw error; }
  }

  async enforce(runtime: RuntimeHandle, policy: ExecutionPolicy) {
    const session = this.active(runtime, false);
    session.ready = false;
    if (policy.privileged || policy.network !== "restricted" || String(policy.cpu) !== session.limits.cpu ||
        policy.memoryGB + "Gi" !== session.limits.memory) throw new Error("Unsupported Kubernetes batch security policy");
    await this.guardNetwork();
    await this.pod(session);
    session.ready = true;
    return { enforced: ["non-root", "restricted admission", "deny-all network", "ephemeral workspace", "resource limits"],
      unsupported: [], boundary: "Kubernetes batch pod" };
  }

  async hydrate(runtime: RuntimeHandle, bundle: HydrationBundle) {
    const session = this.active(runtime);
    if (session.launched || Object.hasOwn(bundle.instructionFiles, "context.json")) throw new Error("Kubernetes batch hydration is closed");
    const files = [];
    for (const [name, value] of Object.entries({ "context.json": JSON.stringify(bundle.contextBundle), ...bundle.instructionFiles })) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name)) throw new Error("Invalid batch instruction path");
      if ((await this.exec(session, ["sh", "-ceu", 'set -C; cat > ".devstudio/$1"', "studio", name], value)).code) {
        throw new Error("Kubernetes batch hydration failed");
      }
      files.push(".devstudio/" + name);
    }
    return { files };
  }

  async launch(runtime: RuntimeHandle, spec: LaunchSpec, line: (stream: "stdout" | "stderr", value: string) => void, exit: (code: number | null) => void) {
    const session = this.active(runtime);
    if (session.launched || spec.keepStdinOpen && !this.config.interactive || spec.remoteHarness || Object.keys(spec.env).length ||
        spec.cwd !== "/workspace" || !spec.command || spec.command.startsWith("-")) throw new Error("Only one non-interactive Kubernetes batch command is supported");
    session.launched = session.busy = true;
    if (spec.keepStdinOpen) {
      try {
        await this.guardNetwork();
        await this.pod(session);
        if (session.closed) throw new Error("Kubernetes session was cancelled");
        session.channel = this.stream(["--context", this.config.context, "--namespace", this.config.namespace,
          "exec", "-i", session.pod, "-c", podContainer, "--", spec.command, ...spec.args],
          (name, value) => { if (!session.closed) line(name, value); },
          code => { session.busy = false; exit(session.closed ? null : code); });
        if (spec.stdin !== undefined) await session.channel.send(spec.stdin);
        return { runtimeId: session.id, pid: session.channel.pid };
      } catch (error) {
        session.channel?.close();
        session.busy = false;
        throw error;
      }
    }
    void this.exec(session, [spec.command, ...spec.args], spec.stdin, this.config.deadlineSeconds * 1000).then(result => {
      session.busy = false;
      if (!session.closed) for (const stream of ["stdout", "stderr"] as const) {
        for (const value of result[stream].split(/\r?\n/)) if (value) line(stream, value);
      }
      exit(!session.closed ? result.code : null);
    }, () => { session.busy = false; exit(null); });
    return { runtimeId: session.id, pid: -1 };
  }

  async writeInput(runtime: RuntimeHandle, text: string | null) {
    const session = this.active(runtime);
    if (!session.busy || !session.channel) throw new Error("Kubernetes input stream is closed");
    await this.guardNetwork();
    await this.pod(session);
    if (session.closed || !session.busy) throw new Error("Kubernetes input stream is closed");
    await session.channel.send(text);
  }

  async inspect(runtime: RuntimeHandle) {
    try { await this.pod(this.active(runtime, false)); return { alive: true, detail: "Kubernetes batch pod running" }; }
    catch (error) { return { alive: false, detail: (error as Error).message }; }
  }

  async checkpoint(runtime: RuntimeHandle) {
    const session = this.active(runtime);
    if (session.busy) throw new Error("Wait for the batch command to finish before checkpointing");
    const result = await this.exec(session, ["sh", "-ceu",
      'git add -A -- . ":(exclude).devstudio"; git diff --cached --binary --full-index "$1" -- . ":(exclude).devstudio"', "studio", session.head]);
    if (result.code) throw new Error("Kubernetes batch checkpoint failed");
    checkPatch(result.stdout, true);
    return { checkpointId: newId("CKPT"), artifact: this.artifacts.put(result.stdout, "text/x-diff") };
  }

  private async cleanup(session: Session) {
    const result = await this.call(["delete", "jobs", "-l", label + "=" + session.id, "--cascade=foreground", "--wait=true",
      "--ignore-not-found=true", "--timeout=45s"], undefined, 50_000);
    if (result.code) throw new Error("Kubernetes cleanup failed for " + session.id + ". Remove the owned Job before retrying.");
  }

  async terminate(runtime: RuntimeHandle) { await this.release(runtime); }
  async release(runtime: RuntimeHandle) {
    const session = this.sessions.get(runtime);
    if (!session) return;
    session.ready = false;
    session.closed = true;
    session.channel?.close();
    await this.cleanup(session);
    this.sessions.delete(runtime);
  }
}
