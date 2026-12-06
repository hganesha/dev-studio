import { STAGE_ALL } from "../common/fsutil.ts";
import { existsSync, rmSync, writeFileSync, appendFileSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { DATA_DIR, checkedGit, ensureDir, git, run } from "../common/fsutil.ts";
import { newId } from "../common/canonical.ts";
import type { Repository, RepositorySnapshot } from "../contracts/index.ts";
import { unlockStaged } from "../skills/stage.ts";

export interface Workspace { workspaceId: string; path: string; repositoryId: string; baseline: string; strategy: "worktree" | "clone" | "snapshot-copy"; owner: string }

/**
 * Workspace manager (§33). Never modifies the user's working tree, index, branches or stash.
 * - worktree: efficient trusted local execution (detached at the immutable baseline)
 * - clone: stronger Git metadata isolation
 * - directory and unborn Git snapshots are materialized before workspace creation
 * Cleanup only removes resources recorded as platform-owned.
 */
export class WorkspaceManager {
  readonly root: string;
  constructor(dataDir = DATA_DIR) { this.root = ensureDir(resolve(dataDir, "workspaces")); }
  private ownerFile = (id: string) => resolve(this.root, `${id}.owner.json`);

  async create(repo: Repository, snap: RepositorySnapshot, owner: string, prefer?: "worktree" | "clone"): Promise<Workspace> {
    const workspaceId = newId("WS");
    const path = resolve(this.root, workspaceId);
    let strategy: Workspace["strategy"] = repo.kind === "git" ? (prefer ?? (snap.strategy.checkout === "clone" ? "clone" : "worktree")) : "snapshot-copy";
    if (snap.includesUncommitted && repo.kind === "git") strategy = "worktree"; // dangling snapshot commit lives in the shared object DB
    if (snap.sourcePath || repo.readOnly || prefer === "clone") strategy = "clone";
    writeFileSync(this.ownerFile(workspaceId), JSON.stringify({ workspaceId, owner, repositoryId: repo.id, strategy, path, createdAt: new Date().toISOString() }));
    try {
      if (strategy === "worktree") {
        await checkedGit(repo.path, "worktree", "add", "--detach", path, snap.commitSha);
      } else if (strategy === "clone") {
        await checkedGit(this.root, "init", "--quiet", path);
        await checkedGit(path, "fetch", "--quiet", snap.sourcePath ?? repo.path, snap.commitSha);
        await checkedGit(path, "checkout", "--quiet", "--detach", snap.commitSha);
      } else {
        throw new Error("legacy directory snapshot must be refreshed before dispatch");
      }
      if (existsSync(join(path, ".devstudio"))) throw new Error("source contains reserved .devstudio path");
      // Platform-private state is excluded from diffs without touching repository-owned files.
      const gitDir = await checkedGit(path, "rev-parse", "--git-dir");
      const excl = resolve(path, gitDir, "info");
      ensureDir(excl);
      appendFileSync(join(excl, "exclude"), "\n.devstudio/\n");
      ensureDir(join(path, ".devstudio"));
      return { workspaceId, path, repositoryId: repo.id, baseline: snap.commitSha, strategy, owner };
    } catch (error) {
      await this.cleanup(workspaceId, repo.path);
      throw error;
    }
  }

  /**
   * Keeps skill bundles staged into the checkout (packages/skills, B3.4) out of every change: Git ignores them, and the
   * paths are recorded outside the checkout so captureChanges strips them even if the agent force-adds or commits them.
   */
  async excludeStaged(ws: { workspaceId: string; path: string }, paths: string[]) {
    if (!paths.length) return;
    const exclude = resolve(ws.path, await checkedGit(ws.path, "rev-parse", "--git-path", "info/exclude"));
    ensureDir(resolve(exclude, ".."));
    appendFileSync(exclude, paths.map(p => `\n/${p}/`).join("") + "\n");
    const file = this.ownerFile(ws.workspaceId);
    const meta = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...meta, stagedSkills: [...new Set([...(meta.stagedSkills ?? []), ...paths])] }));
  }

  /** Checkout-relative paths of the skill bundles staged into a workspace. */
  stagedPaths(workspaceId?: string): string[] {
    if (!workspaceId || !this.owned(workspaceId)) return [];
    return JSON.parse(readFileSync(this.ownerFile(workspaceId), "utf8")).stagedSkills ?? [];
  }

  async captureChanges(ws: { path: string; workspaceId?: string }, baseline: string, message?: string, author = "devstudio-agent") {
    await checkedGit(ws.path, ...STAGE_ALL);
    const staged = this.stagedPaths(ws.workspaceId);
    if (staged.length) await checkedGit(ws.path, "rm", "-r", "--cached", "--quiet", "--ignore-unmatch", "--", ...staged);
    const internal = await git(ws.path, "diff", "--cached", "--quiet", baseline, "--", ".devstudio");
    if (internal.code) throw new Error("workspace contains staged platform-private state");
    const result = await git(ws.path, "diff", "--cached", "--binary", baseline);
    if (result.code) throw new Error(result.stderr);
    const paths = await git(ws.path, "diff", "--cached", "--name-only", "--no-renames", "-z", baseline);
    if (paths.code) throw new Error(paths.stderr);
    const diff = result.stdout;
    const files = paths.stdout.split("\0").filter(Boolean);
    // Squash the complete candidate tree, including commits made by the harness.
    let commit: string | undefined;
    if (files.length && message) {
      const tree = await checkedGit(ws.path, "write-tree");
      commit = await checkedGit(ws.path, "-c", `user.name=${author}`, "-c", "user.email=agent@devstudio.local", "commit-tree", tree, "-p", baseline, "-m", message);
    }
    return { diff, files, commit };
  }

  async applyPatch(ws: { path: string }, diff: string) {
    if (!diff.trim()) return { ok: true, detail: "empty diff" };
    const p = join(ws.path, ".devstudio", "checkpoint.patch"); writeFileSync(p, diff);
    const r = await git(ws.path, "apply", "--index", "--whitespace=nowarn", p);
    return { ok: r.code === 0, detail: r.code === 0 ? "checkpoint diff applied" : r.stderr };
  }

  owned(workspaceId: string) { return existsSync(this.ownerFile(workspaceId)); }

  async cleanup(workspaceId: string, repoPath?: string): Promise<boolean> {
    if (!this.owned(workspaceId)) return false; // never remove resources we do not own
    const meta = JSON.parse(readFileSync(this.ownerFile(workspaceId), "utf8"));
    for (const rel of meta.stagedSkills ?? []) unlockStaged(meta.path, rel); // staged skills are read-only
    if (meta.strategy === "worktree" && repoPath) { await git(repoPath, "worktree", "remove", "--force", meta.path); await git(repoPath, "worktree", "prune"); }
    if (existsSync(meta.path)) rmSync(meta.path, { recursive: true, force: true });
    rmSync(`${meta.path}.members`, { recursive: true, force: true }); // per-repository results of a shared workspace
    rmSync(this.ownerFile(workspaceId), { force: true });
    return true;
  }
}
export { run };
