/**
 * Directory names for repositories that share one workspace. The planner (when it names a repository in a scope glob)
 * and the runtime (when it lays the workspace out) must agree, so both derive them here, from the same ordered list.
 * Names are made path-safe; a repeat gets a numeric suffix.
 */
export function directoryNames(names: string[]): string[] {
  const taken = new Set<string>();
  return names.map(name => {
    const base = name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_") || "repo";
    let candidate = base;
    for (let n = 2; taken.has(candidate); n++) candidate = `${base}-${n}`;
    taken.add(candidate);
    return candidate;
  });
}

/** Directory for each repository id, in the order of `repositories` (use the task's repository order). */
export function repositoryDirectories(repositories: { id: string; name: string }[]): Record<string, string> {
  const dirs = directoryNames(repositories.map(repo => repo.name));
  return Object.fromEntries(repositories.map((repo, i) => [repo.id, dirs[i]]));
}
