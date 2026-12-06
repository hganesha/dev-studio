import { posix, win32 } from "node:path";
import type { SkillEvidence } from "../../packages/contracts/index.ts";
import { object } from "./permissions.ts";

/** Bridge inventories are untrusted. Match one locked command, its source and the staged bytes together. */
export class BridgeSkillCommands {
  private rows?: unknown[];
  private selected?: SkillEvidence;
  private command(ev: SkillEvidence) {
    const name = ev.resolution.binding?.nativeName ?? ev.staged.path?.split("/").at(-1) ?? ev.skillId;
    return ev.integrationId === "pi.acp" && !name.startsWith("skill:") ? "skill:" + name : name;
  }
  constructor(private evidence: SkillEvidence[], private cwd: string, private intact: (id: string) => boolean,
      private persist: (rows: SkillEvidence[]) => void) {}
  get received() { return this.rows !== undefined; }
  get needsInventory() { return this.evidence.some(ev => ev.resolution.route === "native"); }
  private matches(ev: SkillEvidence, file: unknown) {
    const path = /^[a-z]:[\\/]/i.test(this.cwd) ? win32 : posix;
    return ev.staged.state === "staged" && !!ev.staged.path && typeof file === "string" &&
      path.isAbsolute(file) && path.normalize(file) === path.join(this.cwd, ev.staged.path, "SKILL.md") && this.intact(ev.skillId);
  }
  private mismatch(ev: SkillEvidence) {
    const rows = this.rows?.filter(r => object(r).name === this.command(ev));
    if (rows?.length !== 1) return "The root inventory must contain exactly one matching command";
    if (ev.integrationId === "pi.acp") return "Pi /skill:name commands omit the source path";
    const air = object(object(object(object(rows[0])._meta).jetbrains).air);
    if (air.kind !== "skill" || !this.matches(ev, air.skillPath)) return "Claude did not identify the approved staged SKILL.md";
  }
  update(rows: unknown) {
    this.rows = Array.isArray(rows) && rows.length <= 256 ? rows : [];
    for (const ev of this.evidence) {
      if (ev.resolution.route !== "native") continue;
      const detail = this.mismatch(ev);
      ev.advertised = detail ? { state: "not-advertised", detail } :
        { state: "advertised", detail: "Claude identified the locked skill path and Studio verified its staged bytes" };
    }
    this.persist(this.evidence);
    if (this.selected?.bindingPolicy === "native-required" && this.mismatch(this.selected))
      throw Error("Required ACP skill was revoked during the turn: " + this.selected.skillId);
  }
  firstPrompt(brief: string) {
    const native = this.evidence.filter(ev => ev.resolution.route === "native")
      .sort((a, b) => Number(b.bindingPolicy === "native-required") - Number(a.bindingPolicy === "native-required"));
    for (const ev of native) {
      const reason = this.mismatch(ev) ?? (ev.resolution.binding?.invocation !== "command" ? "No locked command binding" :
        this.selected ? "Only one leading command is supported" : undefined);
      if (!reason) { this.selected = ev; continue; }
      const required = ev.bindingPolicy === "native-required";
      const candidates = ev.resolution.candidates.map(c => c.outcome === "chosen" ? { ...c, outcome: "downgraded" as const, reason } : c);
      ev.resolution = required ? { route: "blocked", candidates, blockedReason: reason } : { route: "task-brief", candidates, fallbackReason: reason };
      ev.invocation = { requested: !required, observed: "not-observable", detail: reason };
      if (required) {
        this.persist(this.evidence);
        throw Error("skill binding blocked: " + ev.skillId + ": " + reason);
      }
    }
    const prefix = this.selected ? "/" + this.command(this.selected) : "";
    if (this.selected) this.selected.invocation = { requested: true, requestedVia: prefix, observed: "not-observed", detail: "Requested in the root prompt" };
    this.persist(this.evidence);
    return prefix ? prefix + "\n" + brief : brief;
  }
  read(file: unknown) {
    if (!this.selected || !this.matches(this.selected, file)) return;
    this.selected.invocation = { ...this.selected.invocation, observed: "observed", proof: String(file), detail: "Completed read of the approved skill" };
    this.persist(this.evidence);
  }
  finished() {
    if (this.selected?.bindingPolicy === "native-required" && this.selected.invocation.observed !== "observed")
      throw Error("Required ACP skill load was not observed: " + this.selected.skillId);
  }
  verified(rows: SkillEvidence[]) {
    return rows.map((row, i) => ({ ...this.evidence[i], staged: row.staged, verified: row.verified }));
  }
}
