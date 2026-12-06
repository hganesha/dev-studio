import type { HarnessId, SkillEvidence } from "../contracts/index.ts";

interface LockedCommand {
  evidence: SkillEvidence;
  name: string;
  harness: HarnessId;
  intact(): boolean;
}
type Row = Record<string, unknown>;
const object = (value: unknown): Row => value && typeof value === "object" ? value as Row : {};

/** One gate belongs to one ACP connection's root session. Child inventories never authorize root prompts. */
export class AcpSkillCommands {
  private rows?: unknown[];
  private selected?: LockedCommand;
  private dispatched = false;

  constructor(private locked: LockedCommand[], private persist: () => void) {}

  get received() { return this.rows !== undefined; }
  get needsInventory() { return this.locked.some(item => item.evidence.resolution.route === "native"); }

  private mismatch(item: LockedCommand): string | undefined {
    const ev = item.evidence;
    if (!this.rows) return "the session has not published a command inventory";
    if (this.rows.length > 256) return "the command inventory exceeds the certified limit";
    const rows = this.rows.map(object).filter(row => row.name === item.name);
    if (!rows.length) return "the command is absent from the latest inventory";
    if (rows.length !== 1) return "the command name is ambiguous";
    if (ev.integrationId !== "fixture.acp") return "the provider has no certified skill-identity metadata";
    const meta = object(object(rows[0]._meta)["devstudio/fixture-skill"]);
    if (meta.id !== ev.skillId || meta.version !== ev.version) return "the command does not identify the locked skill and version";
    if (ev.staged.state !== "staged" || meta.path !== ev.staged.path || meta.digest !== ev.bundleDigest || !item.intact())
      return "the advertised path or staged bytes do not match the approved bundle digest";
    return undefined;
  }

  update(rows: unknown) {
    this.rows = Array.isArray(rows) ? rows : [];
    for (const item of this.locked) {
      const reason = this.mismatch(item);
      item.evidence.advertised = reason ? { state: "not-advertised", detail: reason }
        : { state: "advertised", detail: "Root inventory identifies the unique locked command, staged path, version and bundle digest" };
    }
    this.persist();
    if (this.dispatched && this.selected && this.selected.evidence.advertised.state !== "advertised" && this.selected.evidence.bindingPolicy === "native-required")
      throw new Error("Required ACP skill was revoked during the turn: " + this.selected.evidence.skillId);
  }

  /** ACP v1 accepts one leading command. Reserve it for a required binding first. */
  firstPrompt(brief: string): string {
    const native = this.locked.filter(item => item.evidence.resolution.route === "native")
      .sort((a, b) => Number(b.evidence.bindingPolicy === "native-required") - Number(a.evidence.bindingPolicy === "native-required"));
    for (const item of native) {
      const ev = item.evidence;
      const why = this.mismatch(item) ?? (ev.resolution.binding?.invocation !== "command" ? "no certified command invocation is locked"
        : this.selected ? "ACP v1 permits one leading command per prompt" : undefined);
      if (!why) { this.selected = item; continue; }
      if (!this.received) ev.advertised = { state: "not-advertised", detail: why };
      const required = ev.bindingPolicy === "native-required";
      const candidates = ev.resolution.candidates.map(c => c.outcome === "chosen" ? { ...c, outcome: "downgraded" as const, reason: why } : c);
      ev.resolution = required ? { route: "blocked", candidates, blockedReason: ev.skillId + ": " + why }
        : { route: "task-brief", binding: { harness: item.harness,
          integrationId: ev.integrationId, kind: "task-brief", invocation: "brief" }, candidates, fallbackReason: why };
      ev.invocation = { requested: !required, ...(!required && { requestedVia: "approved procedure in the task brief" }),
        observed: "not-observable", detail: why };
    }
    const blocked = native.filter(i => i.evidence.resolution.route === "blocked");
    if (blocked.length) {
      for (const { evidence } of this.locked) {
        evidence.invocation = { requested: false, observed: "not-observable", detail: evidence.resolution.blockedReason ?? "A required skill blocked the prompt" };
      }
      this.persist();
      throw new Error("skill binding blocked: " + blocked.map(i => i.evidence.resolution.blockedReason).join("; "));
    }
    this.dispatched = true;
    if (this.selected) this.selected.evidence.invocation = { requested: true, requestedVia: "/" + this.selected.name,
      observed: "not-observed", detail: "The command was requested at the start of the root prompt" };
    this.persist();
    return this.selected ? "/" + this.selected.name + "\n" + brief : brief;
  }

  /** Fixture-only completed read, correlated with the dispatched command and verified staged bytes. */
  read(path: unknown) {
    const item = this.selected;
    if (!this.dispatched || !item || item.evidence.integrationId !== "fixture.acp" ||
        path !== item.evidence.staged.path + "/SKILL.md" || !item.intact()) return;
    item.evidence.invocation = { ...item.evidence.invocation, observed: "observed", proof: String(path),
      detail: "The fixture completed a read of the approved staged SKILL.md" };
    this.persist();
  }

  finished() {
    if (this.selected?.evidence.bindingPolicy === "native-required" && this.selected.evidence.invocation.observed !== "observed")
      throw new Error("Required ACP skill load was not observed: " + this.selected.evidence.skillId);
  }
}
