import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRIDGE_SHA256, IMAGE_SERVER, SERVER } from "./bridge-image.ts";
import { spawn } from "node:child_process";
import { run } from "../common/fsutil.ts";
import type { ArtifactStore } from "../artifact-store/cas.ts";
import type { EnvironmentLease, ExecutionAttempt, ExecutionPlan, RuntimeHandle, ToolDefinition, ToolInvocation, ToolManifest } from "../contracts/index.ts";
import { digestOf, newId, nowIso } from "../common/canonical.ts";
import type { LeaseManager } from "../execution-runtime/lease-manager.ts";
import { redact } from "../github-app/redact.ts";
import { approvedPlanDigest } from "../planning-engine/supervisor.ts";
import { compileToolManifest, findingsSchema, packageSchema, publicPackage, TOOL_REGISTRY } from "./registry.ts";
import { handleCall, handles } from "./handlers.ts"; // wave3-B

const MAX_INPUT = 8_192;
const MAX_FRAME = 16 * 1024;
const MAX_OUTPUT = 64 * 1024;
const MAX_CALLS = 128;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
class Refusal extends Error {}

export interface ToolBinding {
  manifest: ToolManifest;
  plan: ExecutionPlan;
  execution: ExecutionAttempt;
  lease: EnvironmentLease;
  leases: LeaseManager;
  artifacts: ArtifactStore;
  onInvocation(record: ToolInvocation): void;
  isActive(): boolean;
  knownSecrets?: () => Iterable<string>;
}

export class StudioToolBroker {
  private calls = 0;
  private closed = false;
  private readonly fence: number;
  private readonly leaseId: string;
  private readonly runnerId: string;
  private readonly runtimeId: string;
  private readonly manifest: ToolManifest;
  private readonly defaultContract: string;
  private readonly packages: Map<string, ReturnType<typeof publicPackage>>;
  constructor(private binding: ToolBinding) {
    const { manifest, plan, execution, lease } = binding;
    const verified = compileToolManifest(plan, execution.workPackageId, execution.executionId, manifest.integrationId, manifest.runtime,
      manifest.runtime === "docker" ? "docker" : manifest.runtime === "remote" ? "runner" : undefined);
    if (verified.digest !== manifest.digest || digestOf(verified) !== digestOf(manifest) || !manifest.tools.length ||
        manifest.blockedReasons.length || execution.planId !== plan.id || execution.initiativeId !== plan.initiativeId ||
        execution.integration?.id !== manifest.integrationId) throw new Error("Studio tool manifest does not match the approved attempt");
    this.manifest = verified;
    this.defaultContract = plan.packages.find(p => p.metadata.id === manifest.workPackageId)?.spec.workflow === "review" ?
      "findings@1" : "work-package@1";
    this.fence = lease.fencingToken;
    this.leaseId = lease.leaseId;
    this.runnerId = lease.runnerId;
    this.runtimeId = lease.runtimeId;
    this.packages = new Map(plan.packages.filter(w => manifest.packageIds.includes(w.metadata.id))
      .map(w => [w.metadata.id, structuredClone(publicPackage(w))]));
    this.authorize();
  }
  close() { this.closed = true; }

  private authorize() {
    const { execution, isActive, leases, plan } = this.binding;
    if (this.closed || !isActive() || !["Provisioning", "Running"].includes(execution.state)) throw new Refusal("attempt inactive");
    if (!plan.approved || plan.approvedDigest !== this.manifest.approvedDigest || approvedPlanDigest(plan) !== this.manifest.approvedDigest ||
        execution.tools && execution.tools.manifestDigest !== this.manifest.digest) throw new Refusal("tool grant changed or approval revoked");
    let lease: EnvironmentLease;
    try { lease = leases.assertValid(this.leaseId, this.fence); } catch { throw new Refusal("lease expired, released or superseded"); }
    if (execution.leaseId !== this.leaseId || lease.executionId !== this.manifest.executionId || lease.workspaceId !== execution.workspaceId ||
        execution.executionId !== this.manifest.executionId || execution.workPackageId !== this.manifest.workPackageId ||
        execution.planId !== this.manifest.planId || execution.integration?.id !== this.manifest.integrationId ||
        execution.placement && execution.placement.runnerId !== this.runnerId ||
        lease.runtimeId !== this.runtimeId || lease.runnerId !== this.runnerId) throw new Refusal("lease is bound to a different attempt or runtime");
  }

  catalog() {
    this.authorize();
    return this.manifest.tools.map(({ mcpName: name, description, inputSchema, outputSchema }) => ({ name, description, inputSchema, outputSchema }));
  }

  private contract(id?: string) {
    const { artifacts, execution } = this.binding;
    const { manifest, defaultContract: defaultId } = this;
    if (id === undefined || id === defaultId) return { contract: defaultId,
      schemas: [{ name: defaultId, schema: defaultId === "findings@1" ? findingsSchema : packageSchema }] };
    const grant = manifest.contracts.find(c => c.id === id);
    const approval = this.binding.plan.contractApprovals?.[id];
    if (!grant || approval?.digest !== grant.digest || approval.artifactRef !== grant.artifactRef ||
        !execution.dependencyInputs?.some(d => d.contract === grant.id && d.digest === grant.digest && d.evidenceRef === grant.artifactRef)) {
      throw new Refusal("contract outside approved resource scope");
    }
    const snapshot = artifacts.getJson<{ planId: string; revision: number; contract: string; files: { path: string; contents: string }[] }>(grant.artifactRef);
    if (!snapshot || digestOf(snapshot) !== grant.digest || snapshot.planId !== manifest.planId ||
        snapshot.revision !== this.binding.plan.revision || snapshot.contract !== id) throw new Refusal("approved contract revision unavailable");
    const schemas = snapshot.files.filter(file => file.path.endsWith(".json")).map(file => {
      if (Buffer.byteLength(file.contents) > MAX_OUTPUT) throw new Refusal("tool result exceeds size limit");
      const schema: unknown = JSON.parse(file.contents);
      if (!object(schema)) throw new Refusal("approved contract is not a JSON schema");
      return { name: file.path, schema };
    });
    if (!schemas.length) throw new Refusal("approved contract contains no JSON schema");
    return { contract: id, schemas };
  }

  invoke(name: unknown, args: unknown) {
    const { manifest } = this;
    const start = Date.now();
    const def = typeof name === "string" && Object.hasOwn(TOOL_REGISTRY, name) ? TOOL_REGISTRY[name as ToolDefinition["id"]] : undefined;
    const record: ToolInvocation = { id: newId("TOOL"), executionId: manifest.executionId, leaseId: this.leaseId,
      manifestDigest: manifest.digest, tool: def?.id ?? "unregistered", ...(def && { version: def.version, schemaDigest: def.schemaDigest }),
      at: nowIso(), durationMs: 0, outcome: "denied", inputBytes: 0, outputBytes: 0 };
    try {
      record.inputBytes = Buffer.byteLength(JSON.stringify(args ?? {}));
      this.authorize();
      if (++this.calls > MAX_CALLS) throw new Refusal("attempt tool call budget exhausted");
      if (!def || !manifest.tools.includes(def)) throw new Refusal("tool is not granted");
      // wave3-B: request tools, contract.validate and connection-backed reads are handled in handlers.ts, after the same checks
      if (handles(def.id)) return handleCall({ binding: this.binding, manifest, def, args, record, contract: id => this.contract(id), authorize: () => this.authorize() });
      const key = def.id === "package.get_spec" ? "packageId" : "contract";
      if (!object(args) || record.inputBytes > MAX_INPUT || Object.keys(args).some(k => k !== key)) throw new Refusal("invalid tool arguments");
      const selector = args[key];
      if (selector !== undefined && (typeof selector !== "string" || !selector.length || selector.length > 256)) throw new Refusal("invalid resource selector");
      const result = def.id === "package.get_spec" ? this.packages.get(selector ?? manifest.workPackageId) : this.contract(selector);
      if (!result) throw new Refusal("package outside approved resource scope");
      const encoded = JSON.stringify(result);
      record.outputBytes = Buffer.byteLength(encoded);
      if (record.outputBytes > MAX_OUTPUT) throw new Refusal("tool result exceeds size limit");
      const known = [...this.binding.knownSecrets?.() ?? []].flatMap(value => [value, JSON.stringify(value).slice(1, -1)]);
      if (redact(encoded, known, MAX_OUTPUT) !== encoded) throw new Refusal("tool result contains restricted content");
      this.authorize();
      record.outcome = "succeeded";
      return { content: [{ type: "text", text: encoded }], structuredContent: result };
    } catch (e) {
      record.outcome = e instanceof Refusal ? "denied" : "failed";
      record.reason = e instanceof Refusal ? e.message : "approved resource unavailable";
      record.outputBytes = 0;
      return { isError: true, content: [{ type: "text", text: record.reason }] };
    } finally {
      record.durationMs = Date.now() - start;
      this.binding.onInvocation(record);
    }
  }
}

export interface StudioMcpConfig { command: string; args: string[]; env: Record<string, string> }

// Keep the credential out of serialized adapter configs while allowing the launch redactor to protect it.
const privateValues = new WeakMap<StudioMcpConfig, string[]>();
export const studioMcpSecrets = (config: StudioMcpConfig) => privateValues.get(config) ?? [];

/** Probe the real child with the standard MCP client. Catalog digests include both advertised schemas. */
async function probe(config: StudioMcpConfig, expected: readonly ToolDefinition[]) {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
  ]);
  const client = new Client({ name: "devstudio-readiness", version: "1" });
  const transport = new StdioClientTransport({ ...config, stderr: "ignore", maxBufferSize: 192 * 1024 });
  try {
    await client.connect(transport, { timeout: 15_000 });
    const list = await client.listTools({}, { timeout: 15_000 });
    if (client.getServerVersion()?.name !== "devstudio-mcp" || !client.getServerCapabilities()?.tools ||
        list.nextCursor || list.tools.length !== expected.length || !expected.every(def =>
          list.tools.some(t => t.name === def.mcpName && digestOf({ inputSchema: t.inputSchema, outputSchema: t.outputSchema }) === def.schemaDigest))) {
      throw new Error("catalog mismatch");
    }
    return { ok: true as const, at: nowIso(), detail: "MCP initialize and tools/list matched the approved catalog" };
  } catch { throw new Error("Studio MCP initialization or catalog probe failed"); }
  finally { await transport.close(); }
}

export interface StudioChannelBroker {
  catalog(): unknown;
  invoke(name: unknown, args: unknown): unknown;
  close(): void;
}

type Reply = { status: number; body: unknown };
type Dispatch = (authorization: unknown, message: unknown) => Promise<Reply>;

/** The ticket gates the exact broker in this closure. No frame can choose a different attempt or upstream. */
function authenticate(ticket: string, broker: StudioChannelBroker): Dispatch {
  const credential = Buffer.from("Bearer " + ticket);
  return async (authorization, message) => {
    const supplied = Buffer.from(typeof authorization === "string" ? authorization : "");
    if (supplied.length !== credential.length || !timingSafeEqual(supplied, credential)) return { status: 403, body: {} };
    try {
      if (object(message)) {
        if (message.op === "list") return { status: 200, body: { tools: await broker.catalog() } };
        if (message.op === "call") return { status: 200, body: await broker.invoke(message.name, message.args) };
      }
      return { status: 400, body: {} };
    } catch { return { status: 403, body: {} }; }
  };
}

async function nativeChannel(dispatch: Dispatch, ticket: string, legacy: boolean) {
  const windows = process.platform === "win32";
  const dir = mkdtempSync(join(windows ? tmpdir() : "/tmp", "ds-mcp-"));
  const socketPath = windows ? "\\\\.\\pipe\\ds-mcp-" + randomBytes(24).toString("hex") : join(dir, "broker.sock");
  const configPath = join(dir, "mcp.json");
  const channelPath = join(dir, "channel.json");
  // Retain the original env contract for standalone callers without a runtime handle.
  const config: StudioMcpConfig = legacy ? { command: process.execPath, args: [SERVER],
    env: { DEVSTUDIO_TOOL_SOCKET: socketPath, DEVSTUDIO_TOOL_TICKET: ticket } } :
    { command: process.execPath, args: [SERVER, channelPath], env: {} };
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 2048 }, async (req, res) => {
    const reply = (code: number, data: unknown) => {
      res.writeHead(code, { "content-type": "application/json", "connection": "close" }).end(JSON.stringify(data));
    };
    if (req.method !== "POST" || req.url !== "/mcp") return reply(404, {});
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const part of req) {
        bytes += part.length;
        if (bytes > MAX_FRAME + 1024) return reply(413, {});
        chunks.push(part);
      }
      const { status, body } = await dispatch(req.headers.authorization, JSON.parse(Buffer.concat(chunks).toString("utf8")));
      reply(status, body);
    } catch { reply(403, {}); }
  });
  server.maxConnections = 16;
  server.setTimeout(5000, s => s.destroy());
  const close = async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    try { rmSync(dir, { recursive: true, force: true }); }
    catch { throw new Error("Could not remove private Studio MCP channel directory"); }
  };
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
    if (!windows) chmodSync(socketPath, 0o600);
    if (!legacy) writeFileSync(channelPath, JSON.stringify({ ticket, socketPath }), { mode: 0o600, flag: "wx" });
    writeFileSync(configPath, JSON.stringify({ mcpServers: { studio: config } }), { mode: 0o600, flag: "wx" });
    return { config, configPath, probeConfig: config, close };
  } catch (error) { await close(); throw error; }
}

/** The Unix socket and private scratch home live entirely inside this attempt's container.
 * A dedicated exec pipe crosses Docker Desktop's VM without a shared mount or any network listener. */
async function dockerChannel(runtimeId: string, dispatch: Dispatch, ticket: string) {
  const check = await run("docker", ["exec", runtimeId, "sha256sum", IMAGE_SERVER], { timeoutMs: 10_000 });
  if (check.code || check.stdout.trim() !== BRIDGE_SHA256 + "  " + IMAGE_SERVER) {
    throw new Error("Studio MCP bridge missing or digest mismatch in the Docker image");
  }
  const dir = "/tmp/ds-mcp-" + randomBytes(16).toString("hex");
  const config: StudioMcpConfig = { command: "node", args: [IMAGE_SERVER, dir + "/channel.json"], env: {} };
  const exec = ["exec", "-i", runtimeId, config.command, IMAGE_SERVER];
  const child = spawn("docker", [...exec, "--relay"], { stdio: ["pipe", "pipe", "ignore"] });
  const finished = new Promise<void>(resolve => child.once("close", () => resolve()));
  let closed = false;
  const close = async () => {
    closed = true;
    child.stdin.end();
    const deadline = setTimeout(() => child.kill("SIGKILL"), 3000);
    try { await finished; } finally { clearTimeout(deadline); }
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => { closed = true; child.kill(); reject(new Error("Docker relay unavailable")); };
      const timeout = setTimeout(fail, 10_000);
      child.once("error", fail);
      child.stdin.on("error", fail);
      child.once("close", () => { clearTimeout(timeout); closed = true; reject(new Error("Docker relay closed")); });
      let buffer = "";
      child.stdout.setEncoding("utf8").on("data", (part: string) => {
        buffer += part;
        for (;;) {
          const end = buffer.indexOf("\n");
          if (end === -1) { if (buffer.length > 2 * MAX_FRAME) fail(); return; }
          if (end > 2 * MAX_FRAME || closed) return fail();
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          try {
            const frame = JSON.parse(line);
            if (frame.ready === true) { clearTimeout(timeout); resolve(); continue; }
            if (!Number.isSafeInteger(frame.id)) return fail();
            void dispatch(frame.authorization, frame.message).then(reply => {
              if (!closed) child.stdin.write(JSON.stringify({ id: frame.id, ...reply }) + "\n");
            }).catch(fail);
          } catch { return fail(); }
        }
      });
      child.stdin.write(JSON.stringify({ dir, ticket, config }) + "\n");
    });
    const probeConfig = { command: "docker", args: [...exec, config.args[1]], env: {} };
    return { config, configPath: dir + "/mcp.json", probeConfig, close };
  } catch (error) { await close(); throw error; }
}

/** A local or pull runner starts the very same bridge; on a pull runner the broker forwards to its controller. */
export async function openStudioToolChannel(runtime: RuntimeHandle | undefined, expected: readonly ToolDefinition[], broker: StudioChannelBroker) {
  const ticket = randomBytes(32).toString("hex");
  const dispatch = authenticate(ticket, broker);
  let channel: Awaited<ReturnType<typeof nativeChannel>> | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    broker.close();
    await channel?.close();
  })();
  try {
    if (runtime && runtime.runtime !== "docker" && runtime.runtime !== "native") throw new Error("Invalid tool runtime");
    channel = runtime?.runtime === "docker" ? await dockerChannel(runtime.runtimeId, dispatch, ticket)
      : await nativeChannel(dispatch, ticket, !runtime);
    privateValues.set(channel.config, [ticket]);
    const checked = await probe(channel.probeConfig, expected);
    return { config: channel.config, configPath: channel.configPath, probe: checked, close };
  } catch (error) {
    await close();
    if (error instanceof Error && (error.message === "Studio MCP initialization or catalog probe failed" ||
        error.message === "Studio MCP bridge missing or digest mismatch in the Docker image")) throw error;
    throw new Error("Could not open private Studio MCP channel");
  }
}

export async function openStudioTools(binding: ToolBinding, runtime?: RuntimeHandle) {
  if (binding.manifest.runtime !== (runtime?.runtime ?? "native") || runtime && binding.lease.runtimeId !== runtime.runtimeId) {
    throw new Error("Studio tool channel is bound to a different runtime");
  }
  return openStudioToolChannel(runtime, binding.manifest.tools, new StudioToolBroker(binding));
}
