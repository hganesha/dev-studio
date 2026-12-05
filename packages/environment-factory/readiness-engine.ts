import { existsSync } from "node:fs";
import { join } from "node:path";
import { runtimeCommand } from "../verification-engine/runtime.ts";
import type { DependencyGraph, ReadinessResult, RuntimeHandle, ResourceBinding } from "../contracts/index.ts";
import type { ComponentRegistry } from "./component-registry.ts";

/** Readiness verification (§12 verification, ENV-12). Unsupported probes are reported explicitly, never faked. */
export async function runReadinessProbes(a: {
  graph: DependencyGraph; registry: ComponentRegistry; runtime: RuntimeHandle; originalRepoPath?: string;
  harnessAuthenticated?: { ok: boolean; detail: string }; bindings?: ResourceBinding[];
}): Promise<ReadinessResult[]> {
  const out: ReadinessResult[] = [];
  const runtimeKind = a.runtime.executionRuntime ?? a.runtime.runtime;
  const seen = new Set<string>();
  for (const n of a.graph.nodes) {
    const c = a.registry.get(n.componentId)!;
    const probes = n.category === "service" && !c.spec.verification.length ? [{ probe: "service.binding", command: undefined }] : c.spec.verification;
    for (const p of probes) {
      const key = `${n.componentId}:${p.probe}:${p.command ?? ""}`; if (seen.has(key)) continue; seen.add(key);
      const t0 = Date.now();
      if ((c.spec as any).delegated) { out.push({ probe: `${n.componentId}:${p.probe}`, ok: true, detail: "delegated to native package manager", durationMs: 0 }); continue; }
      if (n.componentId === "capability.studio-client" && p.probe === "capability.gateway") {
        // Saved plans include the broad Studio capability and contract labels even for no-tool runs.
        // Only an explicit bridge requirement needs to stop dispatch.
        const blocking = !n.optional && n.reasons.some(r => r.capability === "mcp.client" || r.capability === n.componentId);
        out.push({ probe: `${n.componentId}:${p.probe}`, ok: false, unsupported: true, blocking,
          detail: "not available: no bridge installed", durationMs: 0 });
        continue;
      }
      if (p.probe === "harness.authentication") {
        const h = a.harnessAuthenticated ?? { ok: false, detail: "no harness authentication manager result" };
        out.push({ probe: `${n.componentId}:harness.authentication`, ok: h.ok, detail: h.detail, durationMs: 0 }); continue;
      }
      if (n.category === "service") {
        const b = (a.bindings ?? a.runtime.bindings)?.find((x) => x.name === n.componentId);
        out.push({ probe: `${n.componentId}:${p.probe}`, ok: !!b || n.optional, unsupported: !b, detail: b ? `bound at ${b.endpoint} (${b.isolation})` : "service provisioning unavailable on this runtime (requires container runtime)", durationMs: 0 }); continue;
      }
      if (p.command && (runtimeKind === "native" || runtimeKind === "docker")) {
        const r = await runtimeCommand(a.runtime, p.command, 15_000);
        const first = (r.stdout || r.stderr).split("\n").find(Boolean)?.slice(0, 120) ?? "";
        const native = c.spec.bindings.native;
        const regex = runtimeKind === "native" && native?.probe === p.command ? native.versionRegex : undefined;
        const observed = regex ? (r.stdout + "\n" + r.stderr).match(new RegExp(regex))?.[1] : undefined;
        const matches = !regex || observed === n.resolvedVersion;
        const detail = r.code ? `probe failed: ${first || `exit ${r.code}`}` : matches ? first : `locked ${n.resolvedVersion}, observed ${observed ?? "unavailable"}`;
        out.push({ probe: `${n.componentId}:${p.probe}`, ok: r.code === 0 && matches || n.optional, detail, durationMs: Date.now() - t0 });
        continue;
      }
      out.push({ probe: `${n.componentId}:${p.probe}`, ok: n.optional || n.category === "os" || n.category === "security" || n.category === "capability", unsupported: true, detail: `probe not executable on ${a.runtime.runtime} runtime; ${n.category === "security" ? "enforced at runtime boundary" : "requires runtime support"}`, durationMs: 0 });
    }
  }
  const ws = a.runtime.workspacePath;
  out.push({ probe: "workspace.isolated", ok: existsSync(ws) && ws !== a.originalRepoPath, detail: ws !== a.originalRepoPath ? `private workspace ${ws}` : "workspace is the original repository!", durationMs: 0 });
  out.push({ probe: "repository.hydrated", ok: existsSync(join(ws, ".git")) || existsSync(ws), detail: existsSync(join(ws, ".git")) ? "git worktree/clone present" : "snapshot copy", durationMs: 0 });
  return out;
}
