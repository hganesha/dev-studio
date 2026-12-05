import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, normalize, resolve } from "node:path";
import YAML from "yaml";
import { canonicalize, digestOf, sha256 } from "../common/canonical.ts";
import { ROOT } from "../common/fsutil.ts";
import type { HarnessId, SkillBinding, SkillBindingPolicy, SkillBundle, SkillBundleFile, SkillBundleOrigin, SkillProposedBehaviour } from "../contracts/index.ts";
import { discoveryPath } from "./discovery.ts";

/**
 * Skill bundles (docs/workchunk-b-scope-and-skills.md B3.2). A bundle is a directory
 * `registries/skills/bundles/<id>/` holding:
 *
 *   SKILL.md      Agent Skills format: YAML frontmatter with `name` (= <id>) and `description`, then the instructions.
 *   bundle.yaml   Studio manifest: skill, origin, sourceRevision, license, references, scripts, bindingPolicy, bindings.
 *   <references>  Files the manifest declares under `references`, loaded by the agent when it needs them.
 *   <scripts>     Executable content, allowed only when the manifest approves its exact SHA-256 under `scripts`.
 *
 * Nothing else may be in the directory, and nothing in it may be a symbolic link. The bundle is content-addressed: its
 * digest covers every file's bytes and the manifest, so a changed binding or a changed byte is a different bundle.
 */
export const BUNDLES_DIR = resolve(ROOT, "registries/skills/bundles");
export const SNAPSHOT_FORMAT = "devstudio.skill-bundle/1";
/** Agent Skills `name`: lowercase letters, digits and single hyphens, at most 64 characters. */
export const BUNDLE_NAME = /^(?=.{1,64}$)[a-z0-9]+(-[a-z0-9]+)*$/;
const ORIGINS: SkillBundleOrigin[] = ["bundled", "upstream-package", "studio-authored"];
const POLICIES: SkillBindingPolicy[] = ["native-required", "brief-fallback-allowed"];
const HARNESSES: HarnessId[] = ["codex", "claude", "opencode", "pi", "fixture"];
const KINDS: SkillBinding["kind"][] = ["skill-file", "native-workflow", "task-brief"];
const INVOCATIONS: SkillBinding["invocation"][] = ["discovery", "command", "typed-input", "rpc", "brief"];
const INTEGRATION = /^[a-z]+\.[a-z-]+$/;

/** The content-addressed form of a bundle: what the artifact store keeps and what staging materializes. */
export interface BundleSnapshot {
  format: typeof SNAPSHOT_FORMAT;
  id: string;
  manifest: {
    skill: string; origin: SkillBundleOrigin; sourceRevision: string; license: string; bindingPolicy: SkillBindingPolicy;
    references: string[]; scripts: { path: string; sha256: string }[];
    /** bindings as declared; the staged path comes from the discovery table, not the digest */
    bindings: Omit<SkillBinding, "stagedPath">[];
  };
  files: (SkillBundleFile & { content: string /* base64 */ })[];
}

export interface LoadedBundle { bundle: SkillBundle; snapshot: BundleSnapshot }
export interface BundleProblem { id: string; problems: string[] }

export class BundleError extends Error {
  constructor(readonly id: string, readonly problems: string[]) { super(`skill bundle ${id}: ${problems.join("; ")}`); }
}

/** Splits `---\n<yaml>\n---\n<body>`. Returns undefined when the file has no frontmatter. */
export function parseFrontmatter(text: string): { data: Record<string, unknown>; body: string } | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return undefined;
  const data = YAML.parse(m[1]);
  return { data: data && typeof data === "object" && !Array.isArray(data) ? data : {}, body: m[2] };
}

/**
 * Frontmatter and body content that changes what a harness may do beyond reading instructions. Each is proposed
 * behaviour that must fit the execution policy; in wave 1 any of them keeps the bundle off native bindings.
 */
export function proposedBehaviour(data: Record<string, unknown>, body: string): SkillProposedBehaviour[] {
  const out: SkillProposedBehaviour[] = [];
  const text = (v: unknown) => typeof v === "string" ? v : JSON.stringify(v);
  if (data["allowed-tools"] !== undefined) out.push({ field: "allowed-tools", value: text(data["allowed-tools"]) });
  if (data.hooks !== undefined) out.push({ field: "hooks", value: text(data.hooks) });
  if (data.model !== undefined) out.push({ field: "model", value: text(data.model) });
  if (data.context === "fork" || data.agent !== undefined) out.push({ field: "fork", value: text(data.context === "fork" ? "context: fork" : `agent: ${text(data.agent)}`) });
  const dynamic = body.match(/!`[^`\n]+`/g);
  if (dynamic) out.push({ field: "dynamic-command", value: dynamic.slice(0, 3).join(", ") });
  return out;
}

const looksLikeScript = (rel: string, mode: number, bytes: Buffer) =>
  rel.startsWith("scripts/") || (mode & 0o111) !== 0 || bytes.subarray(0, 2).toString("latin1") === "#!";

/** Every entry under `dir`, relative and with forward slashes. Symbolic links are reported, never followed. */
function walk(dir: string, rel = "", out: { files: string[]; symlinks: string[] } = { files: [], symlinks: [] }) {
  for (const name of readdirSync(join(dir, rel)).sort()) {
    const path = rel ? `${rel}/${name}` : name;
    const st = lstatSync(join(dir, path));
    if (st.isSymbolicLink()) out.symlinks.push(path);
    else if (st.isDirectory()) walk(dir, path, out);
    else if (st.isFile()) out.files.push(path);
    else out.symlinks.push(path); // devices, sockets and FIFOs are refused like links
  }
  return out;
}

const safeRelative = (p: unknown): p is string => typeof p === "string" && !!p && !isAbsolute(p) && !p.includes("\\") &&
  normalize(p) === p && !p.split("/").some(part => part === ".." || part === "." || part === "");

function binding(raw: any, problems: string[], index: number): Omit<SkillBinding, "stagedPath"> | undefined {
  const where = `bindings[${index}]`;
  if (!raw || typeof raw !== "object") { problems.push(`${where} is not a mapping`); return undefined; }
  const bad: string[] = [];
  if (!HARNESSES.includes(raw.harness)) bad.push(`harness must be one of ${HARNESSES.join(", ")}`);
  if (typeof raw.integrationId !== "string" || !INTEGRATION.test(raw.integrationId)) bad.push("integrationId must look like claude.cli");
  else if (typeof raw.harness === "string" && !raw.integrationId.startsWith(`${raw.harness}.`)) bad.push(`integrationId ${raw.integrationId} does not belong to ${raw.harness}`);
  if (!KINDS.includes(raw.kind)) bad.push(`kind must be one of ${KINDS.join(", ")}`);
  const invocation = raw.invocation ?? (raw.kind === "task-brief" ? "brief" : raw.kind === "skill-file" ? "discovery" : undefined);
  if (!INVOCATIONS.includes(invocation)) bad.push(`invocation must be one of ${INVOCATIONS.join(", ")}`);
  if (raw.nativeName !== undefined && (typeof raw.nativeName !== "string" || !BUNDLE_NAME.test(raw.nativeName))) bad.push("nativeName must be a lowercase hyphenated name");
  if (raw.requiredTools !== undefined && !(Array.isArray(raw.requiredTools) && raw.requiredTools.every((t: unknown) => typeof t === "string"))) bad.push("requiredTools must be a list of tool names");
  if (bad.length) { problems.push(`${where}: ${bad.join("; ")}`); return undefined; }
  return { harness: raw.harness, integrationId: raw.integrationId, kind: raw.kind, invocation,
    ...(raw.nativeName && { nativeName: raw.nativeName }), ...(raw.requiredTools?.length && { requiredTools: raw.requiredTools }) };
}

/** Loads and validates one bundle directory. Throws BundleError listing every problem found. */
export function loadBundle(id: string, root = BUNDLES_DIR): LoadedBundle {
  const dir = join(root, id);
  const problems: string[] = [];
  if (!BUNDLE_NAME.test(id)) problems.push("the directory name must be lowercase letters, digits and single hyphens (at most 64)");
  const top = existsSync(dir) ? lstatSync(dir) : undefined;
  if (!top) throw new BundleError(id, ["no such bundle directory"]);
  if (top.isSymbolicLink() || !top.isDirectory()) throw new BundleError(id, ["the bundle must be a real directory, not a link"]);
  const { files, symlinks } = walk(dir);
  for (const link of symlinks) problems.push(`${link} is a symbolic link or special file; bundles may contain regular files only`);

  // ── manifest ──
  let manifest: any = {};
  if (!files.includes("bundle.yaml")) problems.push("bundle.yaml is missing");
  else {
    try { manifest = YAML.parse(readFileSync(join(dir, "bundle.yaml"), "utf8")) ?? {}; }
    catch (e: any) { problems.push(`bundle.yaml does not parse: ${e?.message ?? e}`); }
  }
  if (typeof manifest.skill !== "string" || !manifest.skill) problems.push("bundle.yaml: skill (the dotted skill ID) is required");
  if (!ORIGINS.includes(manifest.origin)) problems.push(`bundle.yaml: origin must be one of ${ORIGINS.join(", ")}`);
  if (typeof manifest.sourceRevision !== "string" || !manifest.sourceRevision) problems.push("bundle.yaml: sourceRevision is required");
  if (typeof manifest.license !== "string" || !manifest.license) problems.push("bundle.yaml: license is required");
  const bindingPolicy: SkillBindingPolicy = manifest.bindingPolicy ?? "brief-fallback-allowed";
  if (!POLICIES.includes(bindingPolicy)) problems.push(`bundle.yaml: bindingPolicy must be one of ${POLICIES.join(", ")}`);
  const references: string[] = manifest.references ?? [];
  if (!Array.isArray(references) || !references.every(safeRelative)) problems.push("bundle.yaml: references must be relative paths inside the bundle");
  const scripts: { path: string; sha256: string }[] = manifest.scripts ?? [];
  if (!Array.isArray(scripts) || !scripts.every(s => safeRelative(s?.path) && /^[0-9a-f]{64}$/.test(s?.sha256 ?? ""))) problems.push("bundle.yaml: scripts must list { path, sha256 } of approved scripts");
  const rawBindings: unknown[] = Array.isArray(manifest.bindings) ? manifest.bindings : [];
  if (manifest.bindings !== undefined && !Array.isArray(manifest.bindings)) problems.push("bundle.yaml: bindings must be a list");
  const bindings = rawBindings.map((b, i) => binding(b, problems, i)).filter((b): b is Omit<SkillBinding, "stagedPath"> => !!b);

  // ── SKILL.md ──
  let description = "";
  let behaviour: SkillProposedBehaviour[] = [];
  if (!files.includes("SKILL.md")) problems.push("SKILL.md is missing");
  else {
    const fm = parseFrontmatter(readFileSync(join(dir, "SKILL.md"), "utf8"));
    if (!fm) problems.push("SKILL.md has no YAML frontmatter");
    else {
      if (fm.data.name !== id) problems.push(`SKILL.md name "${String(fm.data.name ?? "")}" must match the directory name "${id}"`);
      if (typeof fm.data.description !== "string" || !fm.data.description.trim()) problems.push("SKILL.md description is required");
      else if (fm.data.description.length > 1024) problems.push("SKILL.md description is longer than 1024 characters");
      else description = fm.data.description.trim();
      behaviour = proposedBehaviour(fm.data, fm.body);
    }
  }

  // ── files: only SKILL.md, declared references and approved scripts travel ──
  const approvedScripts = new Map((Array.isArray(scripts) ? scripts : []).map(s => [s?.path, s?.sha256]));
  const out: BundleSnapshot["files"] = [];
  for (const path of files) {
    if (path === "bundle.yaml") continue;
    const bytes = readFileSync(join(dir, path));
    const mode = lstatSync(join(dir, path)).mode;
    const hash = sha256(bytes);
    const script = looksLikeScript(path, mode, bytes);
    if (script) {
      const approved = approvedScripts.get(path);
      if (!approved) { problems.push(`${path} is a script that bundle.yaml does not approve`); continue; }
      if (approved !== hash) { problems.push(`${path} does not match its approved SHA-256`); continue; }
    } else if (path !== "SKILL.md" && !(Array.isArray(references) && references.includes(path))) {
      problems.push(`${path} is not declared under references in bundle.yaml`); continue;
    }
    out.push({ path, sha256: hash, size: bytes.length, role: path === "SKILL.md" ? "skill" : script ? "script" : "reference", content: bytes.toString("base64") });
  }
  for (const ref of Array.isArray(references) ? references : []) if (!files.includes(ref)) problems.push(`declared reference ${ref} is missing`);
  for (const s of approvedScripts.keys()) if (s && !files.includes(s)) problems.push(`approved script ${s} is missing`);
  if (problems.length) throw new BundleError(id, problems);

  const snapshot: BundleSnapshot = {
    format: SNAPSHOT_FORMAT, id,
    manifest: { skill: manifest.skill, origin: manifest.origin, sourceRevision: manifest.sourceRevision, license: manifest.license, bindingPolicy,
      references: [...references].sort(), scripts: [...scripts].sort((a, b) => a.path.localeCompare(b.path)), bindings },
    files: out,
  };
  return { snapshot, bundle: bundleOf(snapshot, description, behaviour) };
}

/** The bundle record a snapshot describes. Its digest is the snapshot's, which is also its artifact-store address. */
export function bundleOf(snapshot: BundleSnapshot, description?: string, behaviour?: SkillProposedBehaviour[]): SkillBundle {
  const skillMd = snapshot.files.find(f => f.path === "SKILL.md");
  const fm = skillMd ? parseFrontmatter(Buffer.from(skillMd.content, "base64").toString("utf8")) : undefined;
  return {
    id: snapshot.id, skillId: snapshot.manifest.skill,
    description: description ?? (typeof fm?.data.description === "string" ? fm.data.description.trim() : ""),
    origin: snapshot.manifest.origin, sourceRevision: snapshot.manifest.sourceRevision, license: snapshot.manifest.license,
    bundleDigest: digestOf(snapshot),
    files: snapshot.files.map(({ content: _content, ...file }) => file),
    bindings: snapshot.manifest.bindings.map(b => {
      const stagedPath = b.kind === "skill-file" ? discoveryPath(b.integrationId, b.nativeName ?? snapshot.id) : undefined;
      return { ...b, ...(stagedPath && { stagedPath }) };
    }),
    bindingPolicy: snapshot.manifest.bindingPolicy,
    proposedBehaviour: behaviour ?? (fm ? proposedBehaviour(fm.data, fm.body) : []),
  };
}

/** Every bundle under `root`: those that load, and the problems of those that do not. */
export function loadBundles(root = BUNDLES_DIR): { bundles: Map<string, LoadedBundle>; problems: BundleProblem[] } {
  const bundles = new Map<string, LoadedBundle>(), problems: BundleProblem[] = [];
  if (!existsSync(root)) return { bundles, problems };
  for (const id of readdirSync(root).sort()) {
    if (id.startsWith(".")) continue;
    try { bundles.set(id, loadBundle(id, root)); }
    catch (e) { problems.push(e instanceof BundleError ? { id: e.id, problems: e.problems } : { id, problems: [String((e as Error)?.message ?? e)] }); }
  }
  return { bundles, problems };
}

/** The exact bytes the artifact store keeps for a snapshot; their SHA-256 is the bundle digest. */
export const snapshotBytes = (snapshot: BundleSnapshot) => canonicalize(snapshot);
/** The artifact-store address of a bundle digest. */
export const snapshotUri = (bundleDigest: string) => `artifact://sha256/${bundleDigest.replace(/^sha256:/, "")}`;

/** Minimal artifact-store surface the skills package needs (packages/artifact-store/cas.ts). */
export interface SnapshotStore { put(content: string | Buffer, mediaType?: string): { uri: string }; get(uri: string): Buffer | null }

/** Keeps a snapshot in the artifact store under its digest, so an approved bundle can be staged even after the registry changes. */
export function keepSnapshot(store: SnapshotStore, snapshot: BundleSnapshot): string {
  const ref = store.put(snapshotBytes(snapshot), "application/vnd.devstudio.skill-bundle+json");
  if (ref.uri !== snapshotUri(digestOf(snapshot))) throw new Error("bundle snapshot address does not match its digest");
  return ref.uri;
}

/**
 * The approved snapshot for a digest: from the artifact store, else from the registry when the registry still holds the
 * identical bundle (then it is kept in the store). Undefined, with the reason, when neither has it.
 */
export function snapshotFor(bundleDigest: string, bundleId: string | undefined, store?: SnapshotStore, root = BUNDLES_DIR):
  { snapshot?: BundleSnapshot; problem?: string } {
  const kept = store?.get(snapshotUri(bundleDigest));
  if (kept) {
    const snapshot = JSON.parse(kept.toString("utf8")) as BundleSnapshot;
    if (snapshot.format !== SNAPSHOT_FORMAT || digestOf(snapshot) !== bundleDigest) return { problem: `stored bundle ${bundleDigest} is not a valid snapshot` };
    return { snapshot };
  }
  if (!bundleId) return { problem: `approved bundle ${bundleDigest} is not in the artifact store and the skill names no bundle` };
  try {
    const { snapshot, bundle } = loadBundle(bundleId, root);
    if (bundle.bundleDigest !== bundleDigest) return { problem: `bundle ${bundleId} changed after approval (registry ${bundle.bundleDigest}, approved ${bundleDigest})` };
    if (store) keepSnapshot(store, snapshot);
    return { snapshot };
  } catch (e) {
    return { problem: e instanceof BundleError ? e.message : `bundle ${bundleId} did not load: ${(e as Error)?.message ?? e}` };
  }
}
