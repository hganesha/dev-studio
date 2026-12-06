import { fixtureSource } from "../harness-fixture/source.ts";
import { resolve } from "node:path";
import { CliHarnessAdapter, launchPrompt, tryJson } from "../harness-common/base.ts";
import { ROOT } from "../../packages/common/fsutil.ts";
import { nowIso } from "../../packages/common/canonical.ts";
import type { AgentEvent, HarnessCapabilities, PreflightResult, AgentContextBundle, RuntimeHandle, LaunchSpec, SessionHandle } from "../../packages/contracts/index.ts";
import { writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Conformance fixture harness (HAR-11). A real child process that follows a deterministic script
 * (from the work package's conformance fixture block) to exercise the full lifecycle: events, edits,
 * steering, environment expansion, hangs and scope violations. It makes no model calls and is always
 * labelled as a fixture in evidence.
 */
class FixtureHarnessAdapter extends CliHarnessAdapter {
  constructor() {
    super({
      id: "fixture", binary: "node", versionArgs: ["--version"],
      declaredSurfaces: ["mcp", "acp", "subagents"],
      capabilities: {
        integration: { preferred: "fixture.cli", fallback: null },
        session: "Session", eventTransport: "JSONL", permissions: "Platform policy only", context: ".devstudio/context.json",
        modelSelection: "None (deterministic script)", customTools: "None",
        supports: { steer: true, resume: false, approvals: false, cancel: true, structuredEvents: true, mcp: false },
      },
      credentialEnv: [], credentialFiles: [],
      buildArgs: () => [resolve(ROOT, "adapters/harness-fixture/agent.mjs")],
      normalize(line): AgentEvent[] { const j = tryJson(line); return j?.type ? [{ ...j, at: nowIso() }] : [{ type: "raw", at: nowIso(), text: line }]; },
    });
  }
  async discover(): Promise<HarnessCapabilities> { const c = await super.discover(); return { ...c, version: "1.0.0 (conformance fixture)" }; }
  authStatus(_runtime?: RuntimeHandle) { return { ok: true, detail: "fixture harness requires no model credentials" }; }
  async preflight(l: any, rt: RuntimeHandle): Promise<PreflightResult> { return super.preflight(l, rt); }
  // Like a CLI harness, the fixture agent gets the launch prompt as an argument (it records it only when its script asks), and the
  // model tier as flags; it echoes the tier in its session line.
  async prepare(ctx: AgentContextBundle, rt: RuntimeHandle): Promise<LaunchSpec> {
    const { model, effort } = ctx.workPackage.spec.execution;
    const script = resolve(ROOT, "adapters/harness-fixture/agent.mjs");
    const args = [launchPrompt(ctx), ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])];
    if (rt.runtime === "docker") return { command: "node", args: ["--input-type=module", "-", ...args], stdin: fixtureSource(script), env: {}, cwd: "/workspace" };
    return { command: process.execPath, args: [script, ...args], env: {}, cwd: rt.workspacePath };
  }
  async steer(session: SessionHandle, instruction: string): Promise<void> {
    const s = this.sessions.get(session.sessionId); if (!s) throw new Error("unknown session");
    appendFileSync(join(s.runtime.workspacePath, ".devstudio", "steer.jsonl"), JSON.stringify({ at: nowIso(), instruction }) + "\n");
    this.push(s, { type: "message", at: nowIso(), text: `steering delivered: ${instruction}` });
  }
}
export const fixtureAdapter = () => new FixtureHarnessAdapter();
export { writeFileSync };
