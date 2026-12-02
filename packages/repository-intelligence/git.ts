import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../common/fsutil.ts";
import type { GitTopology } from "../contracts/index.ts";

/** REPO-002/003: Git topology and dirty-state detection. Read-only — never mutates the user's repository. */
export async function inspectGit(root: string): Promise<GitTopology> {
  const empty: GitTopology = { isGit: false, branches: [], remotes: [], worktrees: [], dirty: false, untracked: [], modified: [], submodules: [], shallow: false, lfs: false, empty: true };
  const inside = await git(root, "rev-parse", "--show-toplevel");
  if (inside.code !== 0) return empty;
  const head = await git(root, "rev-parse", "HEAD");
  const [branch, branches, remotes, worktrees, status, shallow] = await Promise.all([
    git(root, "rev-parse", "--abbrev-ref", "HEAD"),
    git(root, "for-each-ref", "--format=%(refname:short)", "refs/heads"),
    git(root, "remote", "-v"),
    git(root, "worktree", "list", "--porcelain"),
    git(root, "status", "--porcelain=v1", "--untracked-files=all"),
    git(root, "rev-parse", "--is-shallow-repository"),
  ]);
  const lines = status.stdout.split("\n").filter(Boolean);
  const untracked = lines.filter((l) => l.startsWith("??")).map((l) => l.slice(3));
  const modified = lines.filter((l) => !l.startsWith("??")).map((l) => l.slice(3));
  const gm = join(root, ".gitmodules");
  const submodules = existsSync(gm) ? [...readFileSync(gm, "utf8").matchAll(/path\s*=\s*(.+)/g)].map((m) => m[1].trim()) : [];
  const ga = join(root, ".gitattributes");
  const remoteSet = new Map<string, string>();
  for (const l of remotes.stdout.split("\n").filter(Boolean)) { const [n, u] = l.split(/\s+/); remoteSet.set(n, u); }
  return {
    isGit: true,
    head: head.code === 0 ? head.stdout.trim() : undefined,
    branch: branch.code === 0 ? branch.stdout.trim() : undefined,
    branches: branches.stdout.split("\n").filter(Boolean),
    remotes: [...remoteSet].map(([name, url]) => ({ name, url })),
    worktrees: worktrees.stdout.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9)),
    dirty: lines.length > 0,
    untracked, modified, submodules,
    shallow: shallow.stdout.trim() === "true",
    lfs: existsSync(ga) && /filter=lfs/.test(readFileSync(ga, "utf8")),
    empty: head.code !== 0,
  };
}
