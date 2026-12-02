import { readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { checkedGit, git } from "../common/fsutil.ts";
import type { Repository, TaskSource, TaskTarget } from "../contracts/index.ts";

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export function branchName(input: unknown) {
  if (input === undefined) return;
  if (typeof input !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(input) || input.endsWith("/") ||
      input.includes("..") || input.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock"))) {
    throw new Error("enter a valid local Git branch name");
  }
  return input;
}

function folderName(input: unknown) {
  if (input === undefined) return;
  if (typeof input !== "string" || input.length > 500 || input.split("/").some(part =>
    !part || [".", "..", ".git", ".devstudio", ".devstudio-data"].includes(part) || /[\\()[\]{}*?!\x00-\x1f]/.test(part))) {
    throw new Error("enter a literal repository-relative folder");
  }
  return input;
}

export function taskSelections(source: unknown, target: unknown, ids: readonly string[]) {
  let sources: Record<string, TaskSource> | undefined;
  let destination: TaskTarget | undefined;
  if (source !== undefined) {
    if (!record(source) || Object.entries(source).some(([id, value]) => !ids.includes(id) || !record(value) ||
        Object.keys(value).some(key => key !== "branch" && key !== "folder"))) throw new Error("invalid task source selection");
    sources = Object.fromEntries(Object.entries(source).flatMap(([id, value]) => {
      const { branch, folder } = value as Record<string, unknown>;
      const selection = { branch: branchName(branch), folder: folderName(folder) };
      return selection.branch || selection.folder ? [[id, selection]] : [];
    }));
  }
  if (target !== undefined) {
    if (!record(target) || Object.keys(target).some(key => key !== "repositoryId" && key !== "branch") ||
        target.repositoryId !== undefined && typeof target.repositoryId !== "string") throw new Error("invalid task target");
    const repositoryId = target.repositoryId as string | undefined;
    const branch = branchName(target.branch);
    if (repositoryId || branch) destination = { repositoryId, branch };
  }
  return { sources, target: destination };
}

export async function sourceOptions(repo: Repository, ref?: unknown) {
  const branch = branchName(ref);
  if (repo.kind !== "git") {
    if (branch) throw new Error("a local folder has no Git branches");
    return { branches: [], folders: [], currentBranch: undefined };
  }
  const [branchList, current] = await Promise.all([
    checkedGit(repo.path, "for-each-ref", "--format=%(refname:short)", "refs/heads/"),
    git(repo.path, "symbolic-ref", "--quiet", "--short", "HEAD"),
  ]);
  const branches = branchList.split("\n").filter(Boolean);
  if (branch && !branches.includes(branch)) throw new Error("source branch does not exist");
  const tree = await git(repo.path, "ls-tree", "-r", "-d", "--name-only", "-z", branch ? "refs/heads/" + branch : "HEAD");
  return { branches, currentBranch: current.stdout.trim() || undefined, folders: tree.code ? [] : tree.stdout.split("\0").filter(Boolean).slice(0, 500) };
}

export async function browseLocalFolders(root: string, requested?: unknown) {
  if (requested !== undefined && (typeof requested !== "string" || !isAbsolute(requested))) throw new Error("enter an absolute local folder");
  const boundary = await realpath(root);
  const path = await realpath((requested as string | undefined) ?? boundary);
  const local = relative(boundary, path);
  if (isAbsolute(local) || local === ".." || local.startsWith(".." + sep)) throw new Error("folder is outside the configured workspace");
  if (!(await stat(path)).isDirectory()) throw new Error("select a directory");
  const entries = await readdir(path, { withFileTypes: true });
  const folders = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
    .map(entry => ({ name: entry.name, path: resolve(path, entry.name) })).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 200);
  return { path, name: basename(path), parent: local ? dirname(path) : undefined, folders };
}
