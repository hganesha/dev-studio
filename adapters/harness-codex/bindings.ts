import { posix, win32 } from "node:path";
import { realpathSync } from "node:fs";
import type { SkillAttempt } from "../../packages/skills/attempt.ts";
import type { SkillEvidence } from "../../packages/contracts/index.ts";
import { checkedGit, git } from "../../packages/common/fsutil.ts";
import type { JsonObject, JsonRpcPeer } from "../harness-common/jsonrpc.ts";
import type { FindingsReport } from "../../packages/verification-engine/workflows.ts";

const object = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
const CODEX_TYPED_SKILL = "App Server typed skill input";
type SkillInput = { type: "skill"; name: string; path: string };

/** Paths reported by App Server live in its workspace namespace, which can differ from the controller's. */
function sourcePath(value: unknown, cwd: string, canonicalCwd?: string) {
  if (typeof value !== "string" || !value) return;
  const path = win32.isAbsolute(cwd) && !posix.isAbsolute(cwd) ? win32 : posix;
  const roots = canonicalCwd ? [cwd, canonicalCwd] : [cwd];
  for (const root of roots) {
    const rel = path.relative(root, path.resolve(root, value)).split(path.sep).join("/");
    if (rel && !path.isAbsolute(rel) && !/[\x00-\x1f\\]/.test(rel) &&
        rel.split("/").every(part => part && !["..", ".", ".git", ".devstudio"].includes(part))) return rel;
  }
}

export class CodexSkillBindings {
  readonly review?: SkillEvidence;
  private files: SkillEvidence[];
  private requested = new Map<string, string>();
  private canonicalCwd: string;
  constructor(private attempt: SkillAttempt, private hostRoot: string, private persist: () => void) {
    const native = attempt.evidence().filter(e => e.resolution.route === "native");
    this.review = native.find(e => e.resolution.binding?.kind === "native-workflow" && e.skillId === "review.code");
    this.files = native.filter(e => e.staged.state === "staged" && e.resolution.binding?.kind === "skill-file");
    this.canonicalCwd = realpathSync(hostRoot);
  }

  async inputs(peer: JsonRpcPeer, cwd: string): Promise<SkillInput[]> {
    if (!this.files.length) return [];
    const inputs: SkillInput[] = [];
    const { data } = await peer.call("skills/list", { cwds: [cwd], forceReload: true }).catch(() => ({ data: undefined }));
    const skills = (Array.isArray(data) ? data : []).map(object)
      .filter(row => row.cwd === cwd || cwd === this.hostRoot && row.cwd === this.canonicalCwd)
      .flatMap(row => Array.isArray(row.skills) ? row.skills.map(object) : []);
    for (const entry of this.files) {
      const rel = entry.staged.path + "/SKILL.md";
      const name = entry.resolution.binding?.nativeName ?? entry.staged.path!.split("/").at(-1)!;
      const match = skills.find(s => s.enabled === true && s.scope === "repo" && s.name === name &&
        sourcePath(s.path, cwd, cwd === this.hostRoot ? this.canonicalCwd : undefined) === rel);
      const intact = this.attempt.stagedSkillIntact(entry.skillId, this.hostRoot);
      if (!match || !intact || this.review) {
        const why = !intact ? "the staged copy no longer matches its approved digest"
          : !Array.isArray(data) ? "skills/list did not return an inventory"
          : !match ? "skills/list omitted the enabled repository skill at the staged path"
          : "review/start cannot accept an additional typed skill input";
        const state = match ? "advertised" : Array.isArray(data) ? "not-advertised" : "not-observable";
        this.attempt.recordCodexSkill(entry.skillId, { advertised: { state, detail: why } }, why);
        this.persist();
        if (entry.bindingPolicy === "native-required") throw new Error(`${entry.skillId}: ${why}`);
        continue;
      }
      inputs.push({ type: "skill", name, path: String(match.path) });
      this.requested.set(rel, entry.skillId);
      this.attempt.recordCodexSkill(entry.skillId, { advertised: { state: "advertised", detail: `skills/list returned enabled repository skill ${name} at ${rel}` },
        invocation: { requested: true, requestedVia: CODEX_TYPED_SKILL, observed: "not-observed", detail: "no completed read of the approved SKILL.md was observed" } });
      this.persist();
    }
    return inputs;
  }

  recordRead(path: unknown, cwd: string, at: string) {
    const rel = sourcePath(path, cwd, cwd === this.hostRoot ? this.canonicalCwd : undefined);
    const id = rel && this.requested.get(rel);
    if (!id || !this.attempt.stagedSkillIntact(id, this.hostRoot)) return;
    this.attempt.recordCodexSkill(id, { invocation: { requested: true, requestedVia: CODEX_TYPED_SKILL,
      observed: "observed", proof: `Codex commandExecution completed a read of ${rel} at ${at}`, detail: "App Server normalized the successful command as a file read" } });
    this.persist();
  }

  steerReviewFromBrief() {
    if (!this.review || this.review.bindingPolicy === "native-required") return false;
    this.attempt.fallbackFromCodexReview(this.review.skillId);
    this.persist();
    return true;
  }

  recordReview(observed: boolean) {
    if (!this.review) return;
    this.attempt.recordCodexSkill(this.review.skillId, { invocation: { requested: true, requestedVia: "review/start",
      observed: observed ? "observed" : "not-observed", ...(observed && { proof: "App Server completed an exitedReviewMode item" }),
      detail: observed ? "Codex finished its native review" : "Codex accepted the native review turn" } });
    this.persist();
  }
}

/** review/start renders its verdict as prose. Capture just the structured reviewer reply before exitedReviewMode. */
export class CodexReview {
  private reply?: string;
  private reviewed = new Set<string>();
  private exited = false;
  private canonicalCwd?: string;
  constructor(private cwd: string, private source: string, private baseline: string) {
    if (cwd === source) this.canonicalCwd = realpathSync(source);
  }
  read(file: unknown) {
    const path = sourcePath(file, this.cwd, this.canonicalCwd);
    if (path && this.reviewed.size < 1024) this.reviewed.add(path);
  }
  capture(item: JsonObject) {
    if (this.exited || item.type !== "message" || item.role !== "assistant" || item.phase === "commentary" || !Array.isArray(item.content)) return;
    const text = item.content.map(object).filter(block => block.type === "output_text" && typeof block.text === "string").map(block => block.text).join("");
    this.reply = Buffer.byteLength(text) <= 256_000 ? text : undefined;
  }
  finish() { this.exited = true; }

  async report(): Promise<string> {
    if (!this.exited || !this.reply) return "";
    let raw: JsonObject;
    try { raw = object(JSON.parse(this.reply)); } catch { return ""; }
    // A custom target can return findings@1 directly. Its source citations still pass through the independent verifier.
    if (Array.isArray(raw.reviewedPaths) && Array.isArray(raw.findings)) return this.reply;
    if (!Array.isArray(raw.findings) || raw.findings.length > 512 || typeof raw.overall_correctness !== "string") return "";
    const findings: FindingsReport["findings"] = [];
    const severity = ["critical", "high", "medium", "low"] as const;
    const lines = new Map<string, string[]>();
    for (const item of raw.findings.map(object)) {
      const location = object(item.code_location);
      const path = sourcePath(location.absolute_file_path, this.cwd, this.canonicalCwd);
      const line = object(location.line_range).start;
      const priority = item.priority;
      if (!path || typeof line !== "number" || !Number.isSafeInteger(line) || line < 1 ||
          typeof priority !== "number" || !Number.isInteger(priority) || !severity[priority] ||
          typeof item.title !== "string" || !item.title.trim() || typeof item.body !== "string") return "";
      if (!lines.has(path)) {
        const entry = await checkedGit(this.source, "--literal-pathspecs", "ls-tree", "-z", this.baseline, "--", path);
        const oid = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry)?.[1];
        if (!oid) return "";
        const blob = await git(this.source, "cat-file", "blob", oid);
        if (blob.code !== 0) return "";
        lines.set(path, blob.stdout.split(/\r?\n/));
      }
      const evidence = lines.get(path)![line - 1]?.trim();
      if (!evidence) return "";
      this.reviewed.add(path);
      findings.push({ path, line, severity: severity[priority], summary: `${item.title}: ${item.body}`, evidence });
    }
    // Only files from the pinned tree count; the reviewer may also read its task brief or untracked staged skills.
    const paths = await checkedGit(this.source, "ls-tree", "-rz", "--name-only", this.baseline);
    const tracked = new Set(paths.split("\0"));
    return JSON.stringify({ reviewedPaths: [...this.reviewed].filter(path => tracked.has(path)), findings });
  }
}
