import type { GitHubPermissionLevel, GitHubPermissions } from "../contracts/index.ts";

/**
 * What each controller operation may ask GitHub for (docs/github-integration-plan.md §3, "Permissions and authority").
 * A token is minted for one operation, one repository and exactly this subset; only `inventory` spans the installation.
 */
export const OPERATION_PERMISSIONS = {
  /** list the repositories an installation can reach (no repository IDs: the one installation-wide scope) */
  inventory: { metadata: "read" },
  /** read one repository's identity, default branch and name after a rename */
  read: { metadata: "read" },
  /** import, fetch and pin source */
  fetch: { metadata: "read", contents: "read" },
  /** push a verified head to a Studio delivery branch, or delete/restore that branch on undo */
  push: { metadata: "read", contents: "write" },
  /** find, open, or close a Studio draft pull request */
  "pull-request": { metadata: "read", pull_requests: "write" },
} as const satisfies Record<string, GitHubPermissions>;
export type GitHubOperationKind = keyof typeof OPERATION_PERMISSIONS;

/** What an installation must grant for Phases 1–2 (import, pin, draft delivery). Nothing else is needed or asked for. */
export const REQUIRED_PERMISSIONS: GitHubPermissions = { metadata: "read", contents: "write", pull_requests: "write" };

const rank: Record<GitHubPermissionLevel, number> = { read: 1, write: 2, admin: 3 };

/** Required permissions the grant does not cover, as `name:level` (write covers read). */
export function missingPermissions(granted: Record<string, string> | undefined, required: GitHubPermissions = REQUIRED_PERMISSIONS): string[] {
  return Object.entries(required).flatMap(([name, level]) =>
    (rank[granted?.[name] as GitHubPermissionLevel] ?? 0) >= rank[level] ? [] : [`${name}:${level}`]);
}

/** The words the UI shows for a permission name. */
export const PERMISSION_WORDS: Record<string, string> = {
  metadata: "Metadata", contents: "Contents", pull_requests: "Pull requests", actions: "Actions", checks: "Checks", statuses: "Commit statuses", workflows: "Workflows",
};
