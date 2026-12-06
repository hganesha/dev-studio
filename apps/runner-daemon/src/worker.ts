import { attachStudioTools } from "../../../adapters/harness-common/studio-tools.ts";
import { openStudioToolChannel, type StudioMcpConfig } from "../../../packages/studio-tools/broker.ts";
import { TOOL_REGISTRY } from "../../../packages/studio-tools/registry.ts";
import { isAgent, validRunnerSource } from "../../../packages/contracts/runner-credentials.ts";
import { checkRunnerCredential, credentialGuard, runnerChoice, selectForAttempt } from "../../../adapters/harness-common/credentials.ts";
import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import type { EnvironmentLease, HarnessId, HarnessIntegrationId, LaunchDescriptor, RuntimeAdapter, RuntimeHandle, ToolDefinition } from "../../../packages/contracts/index.ts";
import { ArtifactStore } from "../../../packages/artifact-store/cas.ts";
import { run, STAGE_ALL } from "../../../packages/common/fsutil.ts";
import { digestOf } from "../../../packages/common/canonical.ts";
import { probeHarnessIntegrations } from "../../../packages/runner-transport/integration-probes.ts";
import { isAcpIntegration, createHarnessRegistry, resolveHarnessAdapter } from "../../../adapters/harness-common/registry.ts";
import { DockerRuntimeAdapter } from "../../../adapters/runtime-docker/index.ts";
import { NativeRuntimeAdapter } from "../../../adapters/runtime-native/index.ts";
import { importWorkspace, checkPatch, readRemoteReport } from "../../../packages/runner-transport/workspace.ts";
import type { JobResult, OutputLine, RunnerJob } from "../../../packages/runner-transport/jobs.ts";
import { workerObjects } from "../../../packages/runner-transport/objects.ts";
import { CREDENTIAL_JOB_VERSION, MAX_PATCH_BYTES, RUNNER_JOB_VERSION, RUNNER_LOSS_MS } from "../../../packages/runner-transport/jobs.ts";
import { runtimeCommand } from "../../../packages/verification-engine/runtime.ts";
import { scrubSecrets } from "../../../packages/persistence/secrets.ts";

interface Instance {
  dir: string;
  adapter: RuntimeAdapter;
  handle: RuntimeHandle;
  baseline: string;
  lines: OutputLine[];
  bytes: number;
  exit?: number | null;
  enforced: boolean;
  contextDigest?: string;
  launchStarted?: boolean;
  preparingTools?: ReturnType<typeof openStudioToolChannel>;
  stopped?: boolean;
  tools?: { channel: Awaited<ReturnType<typeof openStudioToolChannel>>; definitions: ToolDefinition[]; digest: string; jobId: string };
  negotiation?: {
    credentialSource?: string;
    descriptorDigest: string;
    accepted?: { integrationId: HarnessIntegrationId; harness: ReturnType<typeof resolveHarnessAdapter>; interactive: boolean };
  };
  interactive?: boolean;
}

function validateDescriptor(descriptor: LaunchDescriptor, harness: HarnessId, contextDigest?: string) {
  if (!descriptor || descriptor.v !== 1 || descriptor.harness !== harness ||
      typeof descriptor.integrationId !== "string" || !descriptor.integrationId.startsWith(harness + ".") ||
      !["auto", "required"].includes(descriptor.requirement) ||
      typeof descriptor.contextDigest !== "string" || descriptor.contextDigest !== contextDigest ||
      (descriptor.expectedVersion !== undefined && typeof descriptor.expectedVersion !== "string")) {
    throw new Error("unsupported launch descriptor or mismatched hydrated context");
  }
}

/** A command job's secrets: plain variable names and token-shaped values only. Errors never repeat a value. */
function checkJobSecrets(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid job secrets");
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 16 || entries.some(([name, value]) => !/^[A-Z][A-Z0-9_]{1,63}$/.test(name) || ["PATH", "HOME", "TMPDIR"].includes(name) ||
      typeof value !== "string" || !value || value.length > 4096 || /\s/.test(value))) throw new Error("invalid job secrets");
  return Object.fromEntries(entries) as Record<string, string>;
}

type RunnerPost = (path: string, body: unknown) => Promise<any>;

/** Replace only the controller's fixed ACP marker, immediately before the local write to the harness. */
function withRunnerMcp(text: string, config: StudioMcpConfig) {
  const message = JSON.parse(text);
  if (message?.method !== "session/new") return text;
  const servers = message.params?.mcpServers;
  if (Array.isArray(servers) && !servers.length) return text;
  const marker = servers?.[0];
  if (!Array.isArray(servers) || servers.length !== 1 || marker?.name !== "studio" || marker.command !== "devstudio-mcp" ||
      !Array.isArray(marker.args) || marker.args.length || !Array.isArray(marker.env) || marker.env.length) {
    throw new Error("invalid Studio ACP server marker");
  }
  message.params.mcpServers = [{ name: "studio", command: config.command, args: config.args,
    env: Object.entries(config.env).map(([name, value]) => ({ name, value })) }];
  return JSON.stringify(message) + "\n";
}

async function closeTools(inst: Instance) {
  inst.stopped = true;
  // A release can race the catalog probe. Wait for its cleanup before removing the runtime.
  const channel = inst.tools?.channel ?? await inst.preparingTools?.catch(() => undefined);
  await channel?.close();
}

export class RunnerWorker {
  private root = mkdtempSync(join(tmpdir(), "devstudio-runner-"));
  private artifacts = new ArtifactStore(this.root);
  private instances = new Map<string, Instance>();
  private generation = 0;
  private closed = false;
  private readonly adapter: RuntimeAdapter;

  constructor(private runnerId: string, readonly runtime: "native" | "docker", private harnesses = createHarnessRegistry()) {
    this.adapter = runtime === "docker" ? new DockerRuntimeAdapter(this.artifacts) : new NativeRuntimeAdapter(this.artifacts);
  }

  async execute(job: RunnerJob, relay?: { epoch: string; post: RunnerPost }): Promise<unknown> {
    if (this.closed || job.deadline < Date.now()) throw new Error("job expired or runner is draining");
    if (![1, 2, 3, CREDENTIAL_JOB_VERSION, RUNNER_JOB_VERSION].includes(job.v ?? 1)) throw new Error("unsupported runner job version");
    if ((job.operation === "launch" || job.operation === "preflight") &&
        (job.input.launchDescriptor !== undefined) !== ((job.v ?? 1) >= 2)) throw new Error("launch descriptor requires runner job protocol v2");
    if (!/^RJOB-[A-Z0-9]+$/.test(job.runtimeId)) throw new Error("invalid remote runtime identifier");
    if (job.operation === "checkCredential") {
      const { agent, source } = job.input;
      if ((job.v ?? 1) < CREDENTIAL_JOB_VERSION || !isAgent(agent) || !validRunnerSource(agent, source, this.runtime === "docker", process.platform === "darwin")) {
        throw new Error("Unsupported credential check");
      }
      return { ok: (await checkRunnerCredential(agent, source, this.runtime)).ok };
    }
    if (job.operation === "provision") {
      if (this.instances.has(job.runtimeId)) throw new Error("runtime already exists");
      const { plan, source, options } = job.input;
      if (plan.runnerId !== this.runnerId || plan.runtime !== this.runtime) throw new Error("runtime plan is not assigned to this worker");
      const dir = mkdtempSync(join(this.root, "workspace-"));
      const generation = this.generation;
      let handle: RuntimeHandle | undefined;
      try {
        await importWorkspace(dir, source, job.v === RUNNER_JOB_VERSION && relay ? workerObjects(this.runnerId, job.id, relay) : undefined);
        writeFileSync(join(dir, ".devstudio", "runner-id"), this.runnerId + "\n");
        handle = await this.adapter.provision(plan, dir, options);
        if (generation !== this.generation || this.closed || Date.now() > job.deadline) throw new Error("provisioning no longer belongs to an active controller");
        this.instances.set(job.runtimeId, { dir, adapter: this.adapter, handle, baseline: source.head, lines: [], bytes: 0, enforced: false });
        return { workdir: handle.runtime === "docker" ? "/workspace" : realpathSync(dir), imageId: handle.imageId, serviceImageIds: handle.serviceImageIds, bindings: handle.bindings };
      } catch (error) {
        if (handle) await this.adapter.release(handle).catch(() => {});
        rmSync(dir, { recursive: true, force: true });
        throw error;
      }
    }
    const inst = this.instances.get(job.runtimeId);
    if (job.operation === "release") {
      if (inst) await this.release(job.runtimeId, inst);
      return null;
    }
    if (!inst) throw new Error("remote runtime has been released or is unknown");
    const { adapter, handle, dir } = inst;
    if (job.operation === "enforce") {
      const report = await adapter.enforce(handle, { ...job.input.policy, allowPaths: [dir], denyPaths: [] });
      inst.enforced = true;
      return report;
    }
    if (!inst.enforced) throw new Error("runtime policy has not been enforced");

    switch (job.operation) {
      case "hydrate": {
        if (Object.keys(job.input.instructionFiles).some(name => !/^[a-zA-Z0-9._-]+$/.test(name) || name === "." || name === "..")) {
          throw new Error("invalid instruction filename");
        }
        if (inst.negotiation || inst.launchStarted) throw new Error("cannot rehydrate after launch negotiation");
        const result = await adapter.hydrate(handle, job.input);
        inst.contextDigest = digestOf(job.input.contextBundle);
        return result;
      }
      case "probeIntegrations": return probeHarnessIntegrations(this.harnesses, job.input.harness, handle);
      case "preflight": {
        const { harness: id, launchDescriptor } = job.input;
        if (inst.launchStarted || inst.preparingTools || inst.tools) throw new Error("launch has already started");
        if (launchDescriptor) {
          validateDescriptor(launchDescriptor, id, inst.contextDigest);
          const source = job.input.credentialSource;
          if (source !== undefined) {
            if ((job.v ?? 1) < CREDENTIAL_JOB_VERSION || !isAgent(id) || !validRunnerSource(id, source, this.runtime === "docker", process.platform === "darwin")) {
              throw new Error("Unsupported runner credential source");
            }
            if (!inst.negotiation) selectForAttempt(handle, id, runnerChoice(id, source, this.runtime));
          }
          if (inst.negotiation && source !== inst.negotiation.credentialSource) throw new Error("cannot change the credential after preflight");
          const descriptorDigest = digestOf(launchDescriptor);
          if (inst.negotiation && inst.negotiation.descriptorDigest !== descriptorDigest) throw new Error("cannot change the launch descriptor");
          inst.negotiation = { descriptorDigest, credentialSource: source };
          const mode = launchDescriptor.integrationId;
          const probes = await probeHarnessIntegrations(this.harnesses, id, handle);
          const probe = probes[mode];
          if (!probe?.ok) throw new Error(`${mode} unavailable on runner: ${probe?.detail ?? "integration not installed"}`);
          if (launchDescriptor.expectedVersion && launchDescriptor.expectedVersion !== probe.version) {
            throw new Error(`${mode} version changed: expected ${launchDescriptor.expectedVersion}, observed ${probe.version ?? "unknown"}`);
          }
          const harness = resolveHarnessAdapter(this.harnesses, id, mode);
          const preflight = await harness.preflight({ leaseId: "-" } as EnvironmentLease, handle);
          const auth = harness.authStatus(handle);
          const interactive = mode === "codex.app-server" || isAcpIntegration(mode);
          if (interactive && !adapter.writeInput) throw new Error(`${mode} requires a duplex runtime`);
          if (auth.ok && preflight.ok) inst.negotiation.accepted = { integrationId: mode, harness, interactive };
          return { auth, version: probe.version, preflight, integrationId: mode, interactive };
        }
        if (inst.negotiation) throw new Error("cannot discard the launch descriptor");
        const harness = this.harnesses[id];
        if (!harness) throw new Error("unknown runner harness");
        const auth = harness.authStatus(handle);
        const caps = await harness.discover();
        const preflight = await harness.preflight({ leaseId: "-" } as EnvironmentLease, handle);
        const interactive = harness.id === "codex" && (this.runtime === "docker" || caps.supportsUserReplies === true);
        return { auth, version: caps.version, preflight, interactive };
      }
      case "prepareTools": {
        const { executionId, leaseId, fencingToken, manifestDigest, integrationId, tools } = job.input;
        if ((job.v ?? 1) < 3 || !relay || !inst.negotiation?.accepted || inst.negotiation.accepted.integrationId !== integrationId ||
            inst.preparingTools || inst.tools || inst.launchStarted || inst.stopped || !Array.isArray(tools) || !tools.length ||
            tools.length > Object.keys(TOOL_REGISTRY).length || !/^EXEC-[A-Z0-9]+$/.test(executionId)) {
          throw new Error("invalid runner tool setup");
        }
        const definitions = tools.map(({ id, schemaDigest }) => {
          if (!Object.hasOwn(TOOL_REGISTRY, id) || TOOL_REGISTRY[id].schemaDigest !== schemaDigest) throw new Error("runner tool schema mismatch");
          return TOOL_REGISTRY[id];
        });
        if (new Set(definitions).size !== definitions.length) throw new Error("duplicate runner tool grant");
        const path = `/runners/${encodeURIComponent(this.runnerId)}/tools/${encodeURIComponent(executionId)}`;
        const scope = { epoch: relay.epoch, runtimeId: job.runtimeId, leaseId, fencingToken, manifestDigest };
        let active = true;
        const forward = async (op: "list" | "call", name?: unknown, args?: unknown) => {
          if (!active || inst.stopped) throw new Error("runner tool channel closed");
          return relay.post(path, { ...scope, jobId: inst.tools?.jobId ?? job.id, op, ...(op === "call" && { name, args }) });
        };
        inst.preparingTools = openStudioToolChannel(handle, definitions, {
          catalog: async () => (await forward("list")).tools,
          invoke: (name, args) => forward("call", name, args),
          close: () => { active = false; },
        });
        try {
          const channel = await inst.preparingTools;
          if (inst.stopped || this.instances.get(job.runtimeId) !== inst || Date.now() > job.deadline) {
            await channel.close();
            throw new Error("runner tool assignment expired");
          }
          inst.tools = { channel, definitions, digest: digestOf(job.input), jobId: job.id };
          return { ok: true };
        } finally { inst.preparingTools = undefined; }
      }
      case "launch": {
        const { harness: id, context, launchDescriptor, toolManifest } = job.input;
        if (toolManifest ? (job.v ?? 1) < 3 || inst.tools?.digest !== digestOf(toolManifest) : inst.tools) {
          throw new Error("runner launch requires the prepared Studio tool manifest");
        }
        if (launchDescriptor) validateDescriptor(launchDescriptor, id, digestOf(context));
        if ((inst.negotiation || launchDescriptor) && (!launchDescriptor || !inst.negotiation?.accepted ||
            inst.negotiation.descriptorDigest !== digestOf(launchDescriptor))) {
          throw new Error("runner launch requires the descriptor accepted at preflight");
        }
        const harness = inst.negotiation?.accepted?.harness ?? this.harnesses[id];
        if (!harness) throw new Error("unknown runner harness");
        // The brief was rendered once on the control plane; a runner never renders prompts itself (docs/prompt-plan.md §3.4).
        if (!job.input.context?.renderedBrief?.launchPrompt) throw new Error("launch job carries no rendered task brief; update the control plane");
        if (inst.launchStarted || inst.preparingTools || inst.stopped) throw new Error("runner cannot start this launch");
        inst.launchStarted = true;
        const spec = await harness.prepare(context, handle);
        if (inst.negotiation?.accepted && !!spec.keepStdinOpen !== inst.negotiation.accepted.interactive) {
          throw new Error("prepared runner launch disagrees with the negotiated input capability");
        }
        if (inst.tools) {
          inst.tools.jobId = job.id;
          const { definitions, channel } = inst.tools;
          await attachStudioTools(spec, handle, inst.negotiation!.accepted!.integrationId, definitions, channel);
        }
        if (inst.stopped) throw new Error("runner launch was cancelled");
        inst.interactive = spec.keepStdinOpen;
        await adapter.launch(handle, spec, (stream, line) => {
          if (inst.bytes < 4 * 1024 * 1024 && line.length <= 1024 * 1024) {
            inst.bytes += Buffer.byteLength(line);
            inst.lines.push({ stream, line: inst.interactive ? line : line.slice(0, 16_384) });
          } else if (inst.interactive && inst.exit === undefined) {
            inst.exit = null;
            void closeTools(inst).finally(() => adapter.terminate(handle)).catch(() => {});
          }
        }, code => {
          if (inst.exit === undefined) inst.exit = code;
          void closeTools(inst).catch(() => { inst.exit = null; });
        });
        return null;
      }
      case "events": {
        const { cursor } = job.input;
        if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > inst.lines.length) throw new Error("invalid event cursor");
        const lines = inst.lines.slice(cursor, cursor + 100);
        return { lines, exit: cursor + lines.length === inst.lines.length ? inst.exit : undefined };
      }
      case "command": {
        const { command, timeoutMs } = job.input;
        const secrets = checkJobSecrets(job.input.secrets);
        // the secrets live for this one command: passed in its environment, never written down, scrubbed from what goes back
        const result = await runtimeCommand(handle, command, Math.min(timeoutMs, Math.max(1, job.deadline - Date.now())), { secretEnv: secrets });
        const max = 8 * 1024 * 1024;
        if (Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > max) throw new Error("remote command output exceeds 8 MiB");
        const values = Object.values(secrets);
        return values.length ? { ...result, stdout: scrubSecrets(result.stdout, values), stderr: scrubSecrets(result.stderr, values) } : result;
      }
      case "input": {
        const { text } = job.input;
        if (!inst.interactive || !adapter.writeInput || text !== null && (typeof text !== "string" || Buffer.byteLength(text) > 256_000)) {
          throw new Error("interactive runtime input unavailable or too large");
        }
        const integration = inst.negotiation?.accepted?.integrationId;
        const input = text && inst.tools && integration && isAcpIntegration(integration)
          ? withRunnerMcp(text, inst.tools.channel.config) : text;
        await adapter.writeInput(handle, input);
        return null;
      }
      case "inspect": return adapter.inspect(handle);
      case "collect": {
        // A live checkpoint must leave the agent's own staged and unstaged changes intact.
        const scratch = job.input === null ? mkdtempSync(join(this.root, "index-")) : undefined;
        const snapshot = async (...args: string[]) => {
          const result = await run("git", args, { cwd: dir, env: scratch ? { ...process.env, GIT_INDEX_FILE: join(scratch, "index") } : undefined });
          if (result.code !== 0) throw new Error(result.stderr || "remote Git snapshot failed");
          return result.stdout;
        };
        let diff: string;
        try {
          if (scratch) await snapshot("read-tree", inst.baseline);
          await snapshot(...STAGE_ALL);
          if ((await snapshot("diff", "--cached", "--name-only", inst.baseline, "--", ".devstudio")).length) return { patch: "", blockedPath: true };
          diff = await snapshot("diff", "--cached", "--binary", "--full-index", inst.baseline);
        } finally {
          if (scratch) rmSync(scratch, { recursive: true, force: true });
        }
        const checkOutput = credentialGuard(handle);
        checkOutput(diff);
        const objects = job.v === RUNNER_JOB_VERSION && relay ? workerObjects(this.runnerId, job.id, relay) : undefined;
        checkPatch(diff, !!objects);
        // Older controllers omitted the report preference. ACP is duplex but can still deliver a file-based report.
        const includeReport = handle.readOnlySource && (job.input?.includeReport ?? !inst.interactive);
        const report = includeReport ? readRemoteReport(dir) : undefined;
        if (report) checkOutput(report);
        const patch = objects && Buffer.byteLength(diff) > MAX_PATCH_BYTES
          ? await objects.write(Buffer.from(diff)) : diff;
        return { patch, report };
      }
      case "steer": {
        if (typeof job.input.instruction !== "string" || job.input.instruction.length > 8_000) throw new Error("invalid steering message");
        appendFileSync(join(dir, ".devstudio", "steer.jsonl"), JSON.stringify({ instruction: job.input.instruction }) + "\n");
        return null;
      }
      case "terminate":
        try { await closeTools(inst); }
        finally { await adapter.terminate(handle); }
        return null;
    }
  }

  private async release(id: string, inst: Instance) {
    this.instances.delete(id);
    try { await closeTools(inst); }
    finally { await inst.adapter.release(inst.handle).finally(() => rmSync(inst.dir, { recursive: true, force: true })); }
  }

  async reset() {
    this.generation++;
    await Promise.allSettled([...this.instances].map(([id, instance]) => this.release(id, instance)));
  }

  async close() {
    this.closed = true;
    await this.reset();
    rmSync(this.root, { recursive: true, force: true });
  }
}

export async function pollJobs(worker: RunnerWorker, runnerId: string, post: RunnerPost, signal: AbortSignal) {
  let epoch: string | undefined;
  let lastContact = Date.now();
  let pending = 0;
  const base = `/runners/${encodeURIComponent(runnerId)}/jobs`;
  try {
    while (!signal.aborted) {
      try {
        const response = await post(base + "/claim", { epoch, jobVersion: RUNNER_JOB_VERSION });
        const disconnected = Date.now() - lastContact > RUNNER_LOSS_MS;
        lastContact = Date.now();
        if (disconnected || response.reset || epoch !== response.epoch) {
          await worker.reset();
          epoch = response.epoch;
        }
        const job: RunnerJob | undefined = response.job;
        if (job) {
          pending++;
          const owner = epoch;
          void (async () => {
            let result: JobResult;
            try { result = { ok: true, value: await worker.execute(job, { epoch: response.epoch, post }) }; }
            catch (error) { result = { ok: false, error: error instanceof Error ? error.message : String(error) }; }
            while (!signal.aborted && epoch === owner && Date.now() < job.deadline) {
              try {
                await post(base + "/" + job.id + "/complete", { epoch: owner, result });
                break;
              } catch (error: any) {
                if (error.status && error.status < 500) break;
                await delay(250);
              }
            }
            pending--;
          })();
        }
      } catch (error) {
        if (Date.now() - lastContact > RUNNER_LOSS_MS) {
          await worker.reset();
          epoch = undefined;
          lastContact = Date.now();
        }
      }
      if (pending < 1 || signal.aborted) await delay(150, undefined, { signal }).catch(() => {});
      else await delay(80, undefined, { signal }).catch(() => {});
    }
  } finally { await worker.close(); }
}
