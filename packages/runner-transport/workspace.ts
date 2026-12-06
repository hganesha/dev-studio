import { appendFileSync, closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkedGit, git, ensureDir } from "../common/fsutil.ts";
import type { WorkspaceObjects } from "../artifact-store/workspace-objects.ts";
import { MAX_DIFF_BYTES, MAX_SOURCE_BYTES, TRANSFER_LIFETIME_MS, type workerObjects } from "./objects.ts";
import { MAX_BUNDLE_BYTES, MAX_PATCH_BYTES, type WorkspaceTransfer } from "./jobs.ts";

export async function exportWorkspace(path: string, storage?: { objects: WorkspaceObjects; workspace: string }): Promise<WorkspaceTransfer> {
  const dir = mkdtempSync(join(tmpdir(), "studio-bundle-"));
  try {
    const file = join(dir, "source.bundle");
    const head = await checkedGit(path, "rev-parse", "HEAD");
    await checkedGit(path, "bundle", "create", file, "HEAD");
    const size = statSync(file).size;
    if (size > MAX_SOURCE_BYTES) throw new Error("remote source bundle exceeds 256 MiB");
    if (size > MAX_BUNDLE_BYTES && !storage) throw new Error("remote source bundle exceeds 16 MiB; upgrade the runner for large transfers");
    const result = await git(path, "diff", "--binary", "--full-index", head, "--", ".", ":(exclude).devstudio");
    if (result.code) throw new Error(result.stderr);
    checkPatch(result.stdout, !!storage);
    const bytes = readFileSync(file);
    const expiresAt = Date.now() + TRANSFER_LIFETIME_MS;
    const bundle = storage && size > MAX_BUNDLE_BYTES
      ? await storage.objects.save(storage.workspace, "bundle", bytes, expiresAt) : bytes.toString("base64");
    const patch = storage && Buffer.byteLength(result.stdout) > MAX_PATCH_BYTES
      ? await storage.objects.save(storage.workspace, "patch", Buffer.from(result.stdout), expiresAt) : result.stdout;
    return { bundle, head, patch };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function importWorkspace(path: string, source: WorkspaceTransfer, objects?: ReturnType<typeof workerObjects>) {
  if (!/^[a-f0-9]{40}$|^[a-f0-9]{64}$/.test(source.head) || typeof source.bundle === "string" && source.bundle.length > Math.ceil(MAX_BUNDLE_BYTES / 3) * 4) {
    throw new Error("invalid source bundle");
  }
  const dir = mkdtempSync(join(tmpdir(), "studio-import-"));
  try {
    const file = join(dir, "source.bundle");
    const bytes = typeof source.bundle === "string" ? Buffer.from(source.bundle, "base64") : await objects?.read("bundle", source.bundle);
    if (!bytes || typeof source.bundle === "string" && bytes.length > MAX_BUNDLE_BYTES) throw new Error("invalid source bundle");
    writeFileSync(file, bytes);
    await checkedGit(path, "init", "-q");
    await checkedGit(path, "fetch", "-q", file, "HEAD");
    if (await checkedGit(path, "rev-parse", "FETCH_HEAD") !== source.head) throw new Error("bundle does not contain the locked source commit");
    await checkedGit(path, "checkout", "-q", "--detach", source.head);
    const reserved = await checkedGit(path, "ls-tree", "HEAD", "--", ".devstudio");
    if (reserved) throw new Error("source contains the reserved .devstudio path");
    ensureDir(join(path, ".devstudio"));
    appendFileSync(join(path, ".git", "info", "exclude"), "\n.devstudio/\n");
    const patch = typeof source.patch === "string" ? source.patch : (await objects?.read("patch", source.patch))?.toString("utf8");
    if (patch === undefined) throw new Error("missing source patch");
    await applyTransportPatch(path, patch, typeof source.patch !== "string");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function checkPatch(patch: string, large = false) {
  if (typeof patch !== "string" || Buffer.byteLength(patch) > (large ? MAX_DIFF_BYTES : MAX_PATCH_BYTES)) {
    throw new Error(large ? "remote workspace patch exceeds 32 MiB" : "remote workspace patch exceeds 8 MiB; upgrade the runner for large transfers");
  }
}

export async function applyTransportPatch(path: string, patch: string, large = false) {
  checkPatch(patch, large);
  if (!patch.trim()) return;
  const dir = mkdtempSync(join(tmpdir(), "studio-patch-"));
  try {
    const file = join(dir, "result.patch");
    writeFileSync(file, patch);
    await checkedGit(path, "apply", "--index", "--whitespace=nowarn", "--exclude=.devstudio", "--exclude=.devstudio/**", file);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function readRemoteReport(path: string) {
  const name = join(path, ".devstudio", "findings.json");
  try {
    if (realpathSync(name) !== join(realpathSync(path), ".devstudio", "findings.json")) throw new Error("invalid remote report path");
    const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 256_000) throw new Error("remote report must be a regular JSON file no larger than 256 KB");
      return readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}
