import { randomUUID } from "node:crypto";
import { newId, nowIso } from "../common/canonical.ts";
import type { HarnessIntegrationId, RuntimeHandle, ToolDefinition } from "../contracts/index.ts";
import { StudioToolBroker, type ToolBinding } from "../studio-tools/broker.ts";
import type { RunnerJobs } from "./jobs.ts";

/** The only tool setup material sent to a worker. The worker obtains every definition from its pinned registry. */
export interface JobToolManifest {
  executionId: string;
  leaseId: string;
  fencingToken: number;
  manifestDigest: string;
  integrationId: HarnessIntegrationId;
  tools: Pick<ToolDefinition, "id" | "schemaDigest">[];
}

interface Channel {
  runnerId: string;
  setupId: string;
  launchId?: string;
  runtimeId: string;
  manifest: JobToolManifest;
  binding: ToolBinding;
  broker: StudioToolBroker;
  claimed: boolean;
  listed: boolean;
}

const fields = ["epoch", "jobId", "runtimeId", "leaseId", "fencingToken", "manifestDigest", "op"];

/** Lives only for this controller epoch. A job authorizes an existing attempt, never a runner-supplied endpoint. */
export class RunnerToolChannels {
  private channels = new Map<string, Channel>();
  private prepared = new WeakSet<RuntimeHandle>();
  constructor(private jobs: RunnerJobs) {}

  async open(runtime: RuntimeHandle, binding: ToolBinding) {
    const { lease, manifest } = binding;
    const runnerId = lease.runnerId;
    if (!this.jobs.supportsStudioTools(runnerId)) throw new Error("upgrade the runner to use Studio tools");
    if (runtime.runnerId !== runnerId || runtime.runtimeId !== lease.runtimeId || manifest.runtime !== "remote" ||
        !manifest.integrationId || this.channels.has(runtime.runtimeId)) throw new Error("invalid runner tool assignment");
    const jobId = randomUUID();
    const input: JobToolManifest = {
      executionId: manifest.executionId, leaseId: lease.leaseId, fencingToken: lease.fencingToken,
      manifestDigest: manifest.digest, integrationId: manifest.integrationId,
      tools: manifest.tools.map(({ id, schemaDigest }) => ({ id, schemaDigest })),
    };
    const channel: Channel = { runnerId, setupId: jobId, runtimeId: runtime.runtimeId, manifest: input,
      binding, broker: new StudioToolBroker(binding), claimed: false, listed: false };
    this.channels.set(runtime.runtimeId, channel);
    const close = async () => {
      if (this.channels.get(runtime.runtimeId) === channel) this.closeRuntime(runtime.runtimeId);
    };
    try {
      const result = await this.jobs.call(runnerId, runtime.runtimeId, "prepareTools", input, 45_000, jobId);
      if (result?.ok !== true || !channel.listed || this.channels.get(runtime.runtimeId) !== channel) {
        throw new Error("runner did not confirm the Studio tool catalog");
      }
      this.prepared.add(runtime);
      // A fixed ACP marker. Only the worker knows the local process configuration.
      return { config: { command: "devstudio-mcp", args: [], env: {} }, configPath: "",
        probe: { ok: true as const, at: nowIso(), detail: "Runner MCP initialize and tools/list matched the approved catalog" }, close };
    } catch (error) {
      await close();
      throw error;
    }
  }

  claim(runtimeId: string, jobId: string, operation: "prepareTools" | "launch") {
    const channel = this.channels.get(runtimeId);
    if (!channel) return;
    if (operation === "prepareTools" && channel.setupId === jobId) channel.claimed = true;
    if (operation === "launch" && channel.listed && !channel.launchId) channel.launchId = jobId;
  }

  forLaunch(runtime: RuntimeHandle) {
    if (!this.prepared.has(runtime)) return;
    const channel = this.channels.get(runtime.runtimeId);
    if (!channel || !this.jobs.supportsStudioTools(channel.runnerId)) throw new Error("runner tool assignment expired before launch");
    return channel.manifest;
  }

  closeRuntime(runtimeId: string) {
    this.channels.get(runtimeId)?.broker.close();
    this.channels.delete(runtimeId);
  }

  closeAll() {
    for (const runtimeId of this.channels.keys()) this.closeRuntime(runtimeId);
  }

  closeRunner(runnerId: string) {
    for (const channel of this.channels.values()) if (channel.runnerId === runnerId) this.closeRuntime(channel.runtimeId);
  }

  handle(runnerId: string, executionId: string, body: unknown) {
    if (!this.jobs.supportsStudioTools(runnerId) || !body || typeof body !== "object" || Array.isArray(body)) return;
    const msg = body as Record<string, unknown>;
    const channel = typeof msg.runtimeId === "string" ? this.channels.get(msg.runtimeId) : undefined;
    if (!channel || !channel.claimed || channel.runnerId !== runnerId) return;
    const { manifest, broker, binding } = channel;
    const allowed = msg.op === "call" ? [...fields, "name", "args"] : fields;
    if (executionId !== manifest.executionId || msg.epoch !== this.jobs.epoch || msg.jobId !== (channel.launchId ?? channel.setupId) ||
        msg.op === "call" && !channel.launchId ||
        msg.leaseId !== manifest.leaseId || msg.fencingToken !== manifest.fencingToken || msg.manifestDigest !== manifest.manifestDigest ||
        (msg.op !== "list" && msg.op !== "call") || Object.keys(msg).some(key => !allowed.includes(key))) {
      binding.onInvocation({ id: newId("TOOL"), executionId: manifest.executionId, leaseId: manifest.leaseId,
        manifestDigest: manifest.manifestDigest, tool: "unregistered", at: nowIso(), durationMs: 0, outcome: "denied",
        reason: "runner tool request does not match its assigned scope", inputBytes: 0, outputBytes: 0 });
      return;
    }
    if (msg.op === "list") {
      const tools = broker.catalog();
      channel.listed = true;
      return { tools };
    }
    return broker.invoke(msg.name, msg.args);
  }
}
