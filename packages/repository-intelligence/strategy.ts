import type { GitTopology, RepositoryStrategy, RepositoryScenario, DependencyFact } from "../contracts/index.ts";

/** REPO-07: Repository strategy resolver — maps discovered scenarios to checkout/delivery behaviour (§5.2). */
export function resolveStrategy(git: GitTopology, ctx: { files: string[]; modules: { path: string }[]; facts: DependencyFact[]; readOnly?: boolean; restricted?: boolean }): RepositoryStrategy {
  const s: RepositoryScenario[] = [];
  const notes: string[] = [];
  if (!git.isGit) { s.push("non-git"); notes.push("Non-Git directory: read-only discovery; initialization requires approval."); }
  if (git.isGit && git.empty) { s.push("empty"); notes.push("Empty repository: bootstrap architecture and build foundations."); }
  if (git.isGit && !git.empty) s.push(git.dirty ? "dirty" : "clean");
  if (git.dirty) notes.push(`Dirty repository: ${git.modified.length} modified / ${git.untracked.length} untracked files preserved; agents work from an approved baseline, never the user's working tree.`);
  if (ctx.modules.length > 1) { s.push("monorepo"); notes.push(`Monorepo: ${ctx.modules.length} modules — affected packages resolved per work package.`); }
  if (git.submodules.length) { s.push("submodules"); notes.push("Submodules: child commits pinned in snapshot."); }
  if (git.lfs) { s.push("lfs"); notes.push("Git LFS: object availability verified before hydration."); }
  if (git.shallow) { s.push("shallow"); notes.push("Shallow clone: required history fetched where authorized."); }
  if (git.isGit && !git.remotes.length && !git.empty) { s.push("local-only"); notes.push("Local-only repository: delivery via local commits or patch bundles."); }
  if (ctx.readOnly) s.push("read-only");
  if (ctx.restricted) s.push("restricted");
  if (ctx.facts.some((f) => f.capability.startsWith("hardware.") || f.conditions?.some((c) => c.os === "darwin" || c.os === "windows"))) { s.push("hardware-dependent"); notes.push("Specialized runner required (platform/hardware constraint)."); }
  if (ctx.facts.some((f) => f.capability === "runtime.dotnet-framework")) s.push("legacy");

  const checkout: RepositoryStrategy["checkout"] = ctx.readOnly ? "read-only" : !git.isGit || git.empty ? "snapshot-copy" : git.submodules.length || git.lfs ? "clone" : "worktree";
  const delivery: RepositoryStrategy["delivery"] = ctx.readOnly || !git.isGit ? "proposal-only" : git.remotes.length ? "pull-request" : "local-commit";
  return { scenarios: s, checkout, delivery, notes };
}
