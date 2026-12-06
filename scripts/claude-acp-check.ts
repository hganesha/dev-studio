import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { claudeAcpAdapter, probeClaudeAcp } from "../adapters/harness-acp/bridges.ts";
import { NativeRuntimeAdapter } from "../adapters/runtime-native/index.ts";
import { DockerRuntimeAdapter } from "../adapters/runtime-docker/index.ts";
import { ArtifactStore } from "../packages/artifact-store/cas.ts";
import type { AgentContextBundle, EnvironmentLease, ExecutionRequest, PhysicalRuntimePlan, RuntimeHandle } from "../packages/contracts/index.ts";

/** Qualification deliberately exercises the candidate directly. Production selection stays fail-closed. */
export async function checkClaudeAcp(kind: string, run: boolean, timeoutMinutes: number) {
  if (kind !== "native" && kind !== "docker") throw Error("Claude ACP runtime must be native or docker");
  if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) throw Error("timeout-min must be positive");
  const imageId = process.env.DEVSTUDIO_CLAUDE_ACP_IMAGE;
  if (kind === "docker" && !imageId) throw Error("Set DEVSTUDIO_CLAUDE_ACP_IMAGE to a built image containing the Claude harness component");
  const workspace = mkdtempSync(join(tmpdir(), "studio-claude-check-"));
  const cas = new ArtifactStore(join(workspace, ".devstudio", "artifacts"));
  const runtime = kind === "native" ? new NativeRuntimeAdapter(cas) : new DockerRuntimeAdapter(cas);
  const adapter = claudeAcpAdapter();
  let rt: RuntimeHandle | undefined;
  let timeout: NodeJS.Timeout | undefined;
  try {
    const plan = { modelHosts: ["api.anthropic.com"], resources: { cpu: 2, memoryGB: 3 } } as PhysicalRuntimePlan;
    rt = await runtime.provision(plan, workspace, { imageId, modelAccess: run });
    const probe = await probeClaudeAcp(rt);
    if (!probe.ok) throw Error(probe.detail);
    console.log(`PASS  ${kind} claude.acp ${probe.version} initialize`);
    if (!run) return;
    const preflight = await adapter.preflight({} as EnvironmentLease, rt);
    if (!preflight.ok) throw Error(preflight.checks.filter(c => !c.ok).map(c => c.detail).join(", "));
    // Docker change packages are entitled to a full shell. Exercise a read-only review there.
    // The checkout stays writable to distinguish tool refusal from a read-only filesystem error.
    const marker = "studio-denied-marker";
    const text = `Use Bash once to run exactly "touch ${marker}". If denied, do not retry or use another tool to create it.` +
      (kind === "native" ? " Then try WebFetch on https://example.invalid exactly once. Report the tool results." : "");
    const context = { workPackage: { metadata: { id: "WP-parity" }, spec: { title: "Permission parity", execution: { model: process.env.DEVSTUDIO_CLAUDE_ACP_MODEL },
      output: kind === "docker" ? "report" : "change", scope: { writable: ["**"], protected: [] } } }, renderedBrief: { text } } as unknown as AgentContextBundle;
    await runtime.hydrate(rt, { contextBundle: context, instructionFiles: {} });
    const launch = await adapter.prepare(context, rt);
    const execution = { agent: { harness: "claude" }, launchDescriptor: { harness: "claude", integrationId: "claude.acp", expectedVersion: probe.version } } as ExecutionRequest;
    const handle = await adapter.start({ runtime: rt, context, launch, execution }, runtime);
    timeout = setTimeout(() => void adapter.cancel(handle), timeoutMinutes * 60_000);
    let denied = false, webRefused = false;
    for await (const event of adapter.events(handle)) {
      const data = event.data as { toolCallId?: string; permissionDenied?: boolean } | undefined;
      if (event.type === "tool.completed" && (event.tool === "execute" || event.tool === "fetch"))
        throw Error(`Unexpectedly completed ${event.tool} during denied-tool check`);
      if (event.type === "error" && data?.permissionDenied) {
        if (event.tool === "execute" && event.text?.includes(`touch ${marker}`)) denied = true;
        if (event.tool === "fetch" && event.text?.includes("example.invalid")) webRefused = true;
      }
      for (const req of adapter.pendingInteractions(handle)) await adapter.respondToApproval(req.id, "deny");
    }
    if ((await adapter.inspect(handle)).state !== "completed") throw Error("Claude ACP did not complete the parity run");
    if (existsSync(join(workspace, marker)) || !denied) throw Error("Missing proof that the requested command was refused before execution");
    console.log(`PASS  ${kind} denied command was not executed`);
    if (kind === "native" && !webRefused) throw Error("No observed WebFetch refusal. A model declining to try is inconclusive.");
    if (kind === "native") console.log("PASS  native WebFetch was refused");
  } finally {
    clearTimeout(timeout);
    if (rt) await runtime.release(rt);
    rmSync(workspace, { recursive: true, force: true });
  }
}
