import { isAbsolute, resolve } from "node:path";
import type { AgentEvent, HarnessIntegrationId } from "../contracts/index.ts";
import { loadObservation } from "./discovery.ts";

/** The file path a normalized tool event names, if any: `{"file_path": …}` as the Claude adapter writes tool input (possibly truncated). */
function eventPath(e: AgentEvent): string | undefined {
  const text = e.text ?? "";
  try { const input = JSON.parse(text); if (typeof input?.file_path === "string") return input.file_path; } catch { /* truncated */ }
  return /"file_path"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(text)?.[1]?.replace(/\\(.)/g, "$1");
}

export interface LoadObservation { observed: "observed" | "not-observed" | "not-observable"; proof?: string; detail: string }

/**
 * Watches an attempt's normalized harness events for a staged skill being loaded (B3.5). On claude.cli a skill counts as
 * observed only when a Read tool event names the staged SKILL.md inside this checkout. A Skill tool call names the skill
 * but not the path it loaded, so it is recorded without being counted. Other integrations report no load event.
 */
export class SkillLoadObserver {
  private seen = new Map<string, { proof?: string; skillTool?: string }>();
  constructor(private integrationId: HarnessIntegrationId, private roots: string[], private targets: { skillId: string; name: string; rel: string }[]) {
    for (const t of targets) this.seen.set(t.skillId, {});
  }

  see(e: AgentEvent) {
    if (loadObservation(this.integrationId) !== "tool-event" || e.type !== "tool.started") return;
    for (const t of this.targets) {
      const state = this.seen.get(t.skillId)!;
      if (state.proof) continue;
      if (e.tool === "Read") {
        const path = eventPath(e);
        if (!path) continue;
        const skillMd = `${t.rel}/SKILL.md`;
        const hit = isAbsolute(path) ? this.roots.some(root => resolve(path) === resolve(root, skillMd)) : resolve("/", path) === resolve("/", skillMd);
        if (hit) state.proof = `Read tool event at ${e.at} on ${path}`;
      } else if (e.tool === "Skill" && (e.text ?? "").includes(`"${t.name}"`)) state.skillTool ??= `Skill tool called with "${t.name}" at ${e.at}`;
    }
  }

  result(skillId: string): LoadObservation {
    if (loadObservation(this.integrationId) !== "tool-event") return { observed: "not-observable", detail: `not observable on this integration (${this.integrationId})` };
    const state = this.seen.get(skillId);
    if (state?.proof) return { observed: "observed", proof: state.proof, detail: "a normalized tool event shows the staged SKILL.md being read" };
    if (state?.skillTool) return { observed: "not-observed", detail: `${state.skillTool}, but the event does not show which path it loaded` };
    return { observed: "not-observed", detail: "no tool event read the staged SKILL.md" };
  }
}
