import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ArtifactStore } from "../artifact-store/cas.ts";
import type { EnvironmentLease, ExecutionAttempt, ExecutionPlan, ToolDefinition, ToolInvocation, ToolManifest } from "../contracts/index.ts";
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
const SERVER = fileURLToPath(new URL("./devstudio-mcp.mjs", import.meta.url));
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
    const verified = compileToolManifest(plan, execution.workPackageId, execution.executionId, manifest.integrationId, manifest.runtime);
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

/** An ACL-private local socket plus a per-attempt ticket; the request cannot supply its own binding or broker address. */
export async function openStudioTools(binding: ToolBinding) {
  const broker = new StudioToolBroker(binding);
  const windows = process.platform === "win32";
  let dir: string;
  try { dir = mkdtempSync(join(windows ? tmpdir() : "/tmp", "ds-mcp-")); }
  catch { throw new Error("Could not create private Studio MCP channel directory"); }
  const socketPath = windows ? "\\\\.\\pipe\\ds-mcp-" + randomBytes(24).toString("hex") : join(dir, "broker.sock");
  const ticket = randomBytes(32).toString("hex");
  const credential = Buffer.from("Bearer " + ticket);
  const config: StudioMcpConfig = { command: process.execPath, args: [SERVER],
    env: { DEVSTUDIO_TOOL_SOCKET: socketPath, DEVSTUDIO_TOOL_TICKET: ticket } };
  const configPath = join(dir, "mcp.json");
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 2048 }, async (req, res) => {
    const supplied = Buffer.from(req.headers.authorization ?? "");
    const reply = (code: number, data: unknown) => {
      res.writeHead(code, { "content-type": "application/json", "connection": "close" }).end(JSON.stringify(data));
    };
    if (supplied.length !== credential.length || !timingSafeEqual(supplied, credential)) return reply(403, {});
    if (req.method !== "POST" || req.url !== "/mcp") return reply(404, {});
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const part of req) {
        bytes += part.length;
        if (bytes > MAX_FRAME + 1024) return reply(413, {});
        chunks.push(part);
      }
      const msg: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!object(msg)) return reply(400, {});
      if (msg.op === "list") return reply(200, { tools: broker.catalog() });
      if (msg.op === "call") return reply(200, broker.invoke(msg.name, msg.args));
      return reply(400, {});
    } catch { return reply(403, {}); }
  });
  server.maxConnections = 16;
  server.setTimeout(5000, s => s.destroy());
  const close = async () => {
    broker.close();
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    try { rmSync(dir, { recursive: true, force: true }); }
    catch { throw new Error("Could not remove private Studio MCP channel directory"); }
  };
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
    if (!windows) chmodSync(socketPath, 0o600);
    writeFileSync(configPath, JSON.stringify({ mcpServers: { studio: config } }), { mode: 0o600, flag: "wx" });
    const checked = await probe(config, binding.manifest.tools);
    return { config, configPath, probe: checked, close };
  } catch (error) {
    await close();
    throw new Error(error instanceof Error && error.message === "Studio MCP initialization or catalog probe failed"
      ? error.message : "Could not open private Studio MCP channel");
  }
}
