import { cpSync, mkdirSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { DATA_DIR, checkedGit, git } from "../common/fsutil.ts";
import { sha256, newId, nowIso } from "../common/canonical.ts";

import type { RepositorySnapshot, RepositoryStrategy } from "../contracts/index.ts";

/**
 * REPO-009: establish an immutable source baseline.
 * - Clean Git repo: the HEAD commit.
 * - Dirty Git repo + includeUncommitted: `git stash create` builds a dangling commit containing the
 *   working-tree changes WITHOUT modifying the user's index, worktree or stash list.
 * - Unborn Git or non-Git directory: a detached private source repository.
 */
export async function createSnapshot(repositoryId: string, root: string, strategy: RepositoryStrategy, includeUncommitted = false,
    dataDir = DATA_DIR, branch?: string): Promise<RepositorySnapshot> {
  const id = newId("SNAP");
  const sourcePath = join(dataDir, "sources", id);
  mkdirSync(sourcePath, { recursive: true });
  try {
    if (branch && includeUncommitted) throw new Error("a named branch snapshot uses committed files");
    const head = await git(root, "rev-parse", "--verify", branch ? "refs/heads/" + branch + "^{commit}" : "HEAD");
    const isGit = await git(root, "rev-parse", "--show-toplevel");
    if (branch && (head.code || isGit.code || resolve(isGit.stdout.trim()) !== resolve(root))) throw new Error("source branch does not exist in this repository");
    if (!head.code && !isGit.code && resolve(isGit.stdout.trim()) === resolve(root)) {
      const stash = includeUncommitted ? await git(root, "stash", "create", "devstudio snapshot") : undefined;
      if (stash?.code) throw new Error(stash.stderr);
      const stashCommit = stash?.stdout.trim();
      const commitSha = stashCommit || head.stdout.trim();
      await checkedGit(sourcePath, "init", "-q");
      await checkedGit(sourcePath, "fetch", "-q", root, commitSha);
      await checkedGit(sourcePath, "checkout", "-q", "--detach", commitSha);
      const tree = await checkedGit(sourcePath, "rev-parse", "HEAD^{tree}");
      return { id, repositoryId, commitSha, treeDigest: `sha256:${sha256(tree)}`, sourcePath,
        includesUncommitted: !!stashCommit, createdAt: nowIso(), strategy, branch };
    }
    // Ignore platform output even if the registered project contains the data directory.
    const ignored = new Set([".git", ".devstudio", ".devstudio-data", "node_modules"]);
    const isUnborn = !isGit.code && resolve(isGit.stdout.trim()) === resolve(root);
    if (!isUnborn || includeUncommitted) {
      cpSync(root, sourcePath, { recursive: true, verbatimSymlinks: true,
        filter: (src) => !ignored.has(basename(src)) && resolve(src) !== resolve(dataDir) });
    }
    await checkedGit(sourcePath, "init", "-q");
    await checkedGit(sourcePath, "add", "-f", "-A");
    await checkedGit(sourcePath, "-c", "user.name=devstudio", "-c", "user.email=devstudio@local", "commit", "-q", "--allow-empty", "-m", "Private source baseline");
    const commitSha = await checkedGit(sourcePath, "rev-parse", "HEAD");
    const tree = await checkedGit(sourcePath, "rev-parse", "HEAD^{tree}");
    return { id, repositoryId, commitSha, treeDigest: `sha256:${sha256(tree)}`, sourcePath,
      includesUncommitted: !isUnborn || includeUncommitted, createdAt: nowIso(), strategy };
  } catch (error) {
    rmSync(sourcePath, { recursive: true, force: true });
    throw error;
  }
}
