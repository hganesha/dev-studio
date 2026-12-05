import type { WorkPackage } from "../contracts/index.ts";

/**
 * A step's scope as it applies to one repository, written relative to that repository. A one-repository step carries
 * repository-relative globs. A step over several repositories carries globs prefixed with each repository's directory
 * in the shared workspace (`api/src/**`), and records that directory on the repository entry.
 */
export function scopeIn(wp: WorkPackage, repositoryId: string): { writable: string[]; protected: string[] } {
  const repositories = wp.spec.repositories;
  if (repositories.length < 2) return repositories[0]?.id === repositoryId ? wp.spec.scope : { writable: [], protected: [] };
  const dir = repositories.find(repository => repository.id === repositoryId)?.dir;
  if (!dir) return { writable: [], protected: [] };
  const inside = (globs: string[]) => globs.filter(glob => glob.startsWith(`${dir}/`)).map(glob => glob.slice(dir.length + 1));
  return { writable: inside(wp.spec.scope.writable), protected: inside(wp.spec.scope.protected) };
}
