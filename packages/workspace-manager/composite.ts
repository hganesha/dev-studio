import { mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { checkedGit, ensureDir, git, run } from "../common/fsutil.ts";
import type { WorkPackage } from "../contracts/index.ts";

/**
 * Shared workspaces. A step that spans repositories, or that needs another repository's integrated code to build and test
 * against, runs in ONE workspace: a synthetic Git repository with one directory per repository. The agent sees every
 * repository side by side and the existing machinery (environment, checkpoint, scope, verification, evidence) treats the
 * whole as a single tree. Changes are split back into one commit per repository afterwards.
 *
 * `write` members may be changed; `read` members are another repository's already-integrated code, mounted so this
 * step's build and tests can use it. A change under a `read` member is a scope violation like any other.
 */
export interface CompositeMember {
  repositoryId: string;
  /** display name of the repository */
  name: string;
  /** directory in the shared workspace */
  dir: string;
  access: "write" | "read";
  /** commit of the repository this member starts from */
  commit: string;
  /** a Git checkout or repository that contains `commit` */
  sourcePath: string;
}

const FIXED = { GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  GIT_AUTHOR_NAME: "devstudio", GIT_AUTHOR_EMAIL: "composite@devstudio.local", GIT_COMMITTER_NAME: "devstudio", GIT_COMMITTER_EMAIL: "composite@devstudio.local" };

/** The commit is a pure function of the members' commits and directories, so a retry rebuilds the identical baseline. */
export async function buildComposite(path: string, members: CompositeMember[]): Promise<{ path: string; commit: string }> {
  if (existsSync(path)) rmSync(path, { recursive: true, force: true });
  ensureDir(path);
  await checkedGit(path, "init", "-q", "-b", "main");
  for (const member of [...members].sort((a, b) => a.dir.localeCompare(b.dir))) {
    const target = join(path, member.dir);
    mkdirSync(target, { recursive: true });
    const archive = join(path, `.${member.dir}.tar`);
    await checkedGit(member.sourcePath, "archive", "--format=tar", "-o", archive, member.commit);
    const untar = await run("tar", ["-xf", archive, "-C", target]);
    rmSync(archive, { force: true });
    if (untar.code !== 0) throw new Error(`could not lay out ${member.name}: ${untar.stderr.trim().slice(0, 200)}`);
  }
  await checkedGit(path, "add", "-A");
  const env = { ...process.env, ...FIXED };
  const commit = await run("git", ["commit", "-q", "--allow-empty", "-m", "shared workspace"], { cwd: path, env });
  if (commit.code !== 0) throw new Error(`could not create the shared workspace: ${commit.stderr.trim().slice(0, 200)}`);
  return { path, commit: await checkedGit(path, "rev-parse", "HEAD") };
}

export interface MemberChange { member: CompositeMember; commit: string; files: string[]; path: string }

/**
 * Splits the shared workspace's result back into one commit per writable repository. `result` is the commit that captured
 * the whole workspace; each member's commit has that member's subtree as its tree and the member's own commit as its parent,
 * created in a small scratch repository under `membersRoot/<dir>`. Members that did not change produce nothing.
 */
export async function splitComposite(sharedPath: string, result: string, members: CompositeMember[], membersRoot: string, message: string): Promise<MemberChange[]> {
  const changes: MemberChange[] = [];
  for (const member of members.filter(m => m.access === "write")) {
    const scratch = join(membersRoot, member.dir);
    rmSync(scratch, { recursive: true, force: true });
    ensureDir(scratch);
    await checkedGit(scratch, "init", "-q");
    await checkedGit(scratch, "fetch", "-q", member.sourcePath, member.commit);
    await checkedGit(scratch, "fetch", "-q", sharedPath, result);
    const tree = await checkedGit(scratch, "rev-parse", `${result}:${member.dir}`).catch(() => "");
    const baseTree = await checkedGit(scratch, "rev-parse", `${member.commit}^{tree}`);
    if (!tree || tree === baseTree) continue;
    const env = { ...process.env, GIT_AUTHOR_NAME: "devstudio-agent", GIT_AUTHOR_EMAIL: "agent@devstudio.local", GIT_COMMITTER_NAME: "devstudio-agent", GIT_COMMITTER_EMAIL: "agent@devstudio.local" };
    const made = await run("git", ["commit-tree", tree, "-p", member.commit, "-m", message], { cwd: scratch, env });
    if (made.code !== 0) throw new Error(`could not record the change to ${member.name}: ${made.stderr.trim().slice(0, 200)}`);
    const commit = made.stdout.trim();
    await checkedGit(scratch, "update-ref", "refs/heads/devstudio-change", commit);
    const names = await git(scratch, "diff", "--name-only", "--no-renames", "-z", member.commit, commit);
    if (names.code) throw new Error(names.stderr);
    changes.push({ member, commit, files: names.stdout.split("\0").filter(Boolean), path: scratch });
  }
  return changes;
}

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** Shell command that runs each member's own command inside its directory, stopping at the first failure. */
export function compositeCommand(parts: { dir: string; command?: string }[]): string | undefined {
  const present = parts.filter(part => part.command?.trim());
  return present.length ? present.map(part => `(cd ${quote(part.dir)} && ${part.command})`).join(" && ") : undefined;
}

/** Workflow checks that only name repository files and run commands from the repository root; these can be moved into a directory. */
const MOVABLE = new Set(["test", "probe", "targetProbe", "sourceProbe", "prepare", "recover", "compatibility", "tolerance", "inputFiles", "samples",
  "metricUnit", "expectedFailure", "minimumImprovementPct", "direction", "migrationOrder", "expectedInventory"]);
export const movableChecks = (checks?: WorkPackage["spec"]["checks"]) => Object.keys(checks ?? {}).every(key => MOVABLE.has(key));

/** The same checks for a repository that lives in `dir` of a shared workspace: commands run there, file paths gain the directory. */
export function checksInDirectory(checks: NonNullable<WorkPackage["spec"]["checks"]>, dir: string) {
  const run = (command: string) => `(cd ${quote(dir)} && mkdir -p .devstudio && { ${command}\n})`;
  const moved = { ...checks };
  for (const key of ["test", "probe", "targetProbe", "sourceProbe", "prepare", "recover"] as const) if (moved[key]) moved[key] = run(moved[key]!);
  if (moved.compatibility) moved.compatibility = moved.compatibility.map(entry => ({ ...entry, command: run(entry.command) }));
  if (moved.inputFiles) moved.inputFiles = moved.inputFiles.map(path => `${dir}/${path}`);
  return moved;
}

/**
 * The step as it runs in a shared workspace: the same step, but scope globs and the verification command are relative to
 * the shared workspace, and every read-only member is protected. A step over several repositories already carries
 * workspace-relative globs and a combined command (the planner wrote them); a one-repository step with mounts gets its
 * own directory prefixed here.
 */
export function inSharedWorkspace(wp: WorkPackage, shared: { repositoryId: string; commit: string; snapshotId?: string }, members: CompositeMember[]): WorkPackage {
  const own = members.find(m => m.access === "write" && m.repositoryId === wp.spec.repositories[0].id)!;
  const spansRepositories = wp.spec.repositories.length > 1;
  const prefix = (globs: string[]) => globs.map(glob => `${own.dir}/${glob}`);
  const scope = spansRepositories ? { ...wp.spec.scope } : { writable: prefix(wp.spec.scope.writable), protected: prefix(wp.spec.scope.protected) };
  scope.protected = [...scope.protected, ...members.filter(m => m.access === "read").map(m => `${m.dir}/**`)];
  const verifyCommand = spansRepositories ? wp.spec.verifyCommand : compositeCommand([{ dir: own.dir, command: wp.spec.verifyCommand }]);
  const checks = !spansRepositories && wp.spec.checks && movableChecks(wp.spec.checks) ? checksInDirectory(wp.spec.checks, own.dir) : wp.spec.checks;
  const publish = wp.spec.publish && { ...wp.spec.publish, dirs: members.filter(m => m.access === "write" && (!wp.spec.publish!.repositories || wp.spec.publish!.repositories.includes(m.repositoryId))).map(m => m.dir) };
  return { ...wp, spec: { ...wp.spec, scope, verifyCommand, ...(checks && { checks }), ...(publish && { publish }), repositories: [{ id: shared.repositoryId, baseline: shared.commit, snapshotId: shared.snapshotId }] } };
}
