import type { GitHubPermissionLevel, GitHubPermissions } from "../contracts/index.ts";

/**
 * What each controller operation may ask GitHub for (docs/github-integration-plan.md §3, "Permissions and authority").
 * A token is minted for one operation, one repository and exactly this subset; only `inventory` spans the installation.
 */
export const OPERATION_PERMISSIONS = {
  /** list the repositories an installation can reach (no repository IDs: the one installation-wide scope) */
  inventory: { metadata: "read" },
  /** read one repository's identity, default branch and name after a rename, and the rules that apply to a branch */
  read: { metadata: "read" },
  /** import, fetch and pin source */
  fetch: { metadata: "read", contents: "read" },
  /** push a verified head to a Studio delivery branch, or delete/restore that branch on undo */
  push: { metadata: "read", contents: "write" },
  /** find, open, or close a Studio draft pull request */
  "pull-request": { metadata: "read", pull_requests: "write" },
  // wave2-B1: observation only (Phase 3). Each is minted on its own, so a missing grant hides one kind of result, not all of them.
  /** read a pull request's state, head and reviews */
  reviews: { metadata: "read", pull_requests: "read" },
  /** read check runs for a commit */
  checks: { metadata: "read", checks: "read" },
  /** read commit statuses for a commit */
  statuses: { metadata: "read", statuses: "read" },
  /** read workflow runs for a commit, and a failed job's log (for a bounded, redacted excerpt) */
  actions: { metadata: "read", actions: "read" },
  // wave3-B1: governed merge (Phase 5). Each is its own mint, so a grant missing for one leaves the other, and everything else, working.
  /** merge one pull request through the REST merge endpoint, or add it to the merge queue (GraphQL `enqueuePullRequest`) */
  merge: { metadata: "read", contents: "write" },
  /** mark one Studio draft ready for review (GraphQL `markPullRequestReadyForReview`) */
  "ready-for-review": { metadata: "read", pull_requests: "write" },
} as const satisfies Record<string, GitHubPermissions>;
export type GitHubOperationKind = keyof typeof OPERATION_PERMISSIONS;

/** What delivery needs (Phases 1–2: import, pin, draft delivery). */
export const DELIVERY_PERMISSIONS: GitHubPermissions = { metadata: "read", contents: "write", pull_requests: "write" };

/**
 * wave2-B1: what CI visibility needs (Phase 3). An installation connected before Phase 3 lacks these: it keeps delivering,
 * and CI says which grant would make it visible.
 */
export const OBSERVATION_PERMISSIONS: GitHubPermissions = { actions: "read", checks: "read", statuses: "read" };

/** wave3-B1: what merging needs. Delivery asks for the same grant, so this names it for the merge panel when it is missing. */
export const MERGE_PERMISSIONS: GitHubPermissions = OPERATION_PERMISSIONS.merge;

/** Everything Studio asks an installation for. Nothing else is needed or asked for. */
export const REQUIRED_PERMISSIONS: GitHubPermissions = { ...DELIVERY_PERMISSIONS, ...OBSERVATION_PERMISSIONS };

const rank: Record<GitHubPermissionLevel, number> = { read: 1, write: 2, admin: 3 };

/** Required permissions the grant does not cover, as `name:level` (write covers read). */
export function missingPermissions(granted: Record<string, string> | undefined, required: GitHubPermissions = REQUIRED_PERMISSIONS): string[] {
  return Object.entries(required).flatMap(([name, level]) =>
    (rank[granted?.[name] as GitHubPermissionLevel] ?? 0) >= rank[level] ? [] : [`${name}:${level}`]);
}

/** Whether a grant covers one operation (write covers read). */
export const grants = (granted: Record<string, string> | undefined, operation: GitHubOperationKind) =>
  missingPermissions(granted, OPERATION_PERMISSIONS[operation]).length === 0;

/** The words the UI shows for a permission name. */
export const PERMISSION_WORDS: Record<string, string> = {
  metadata: "Metadata", contents: "Contents", pull_requests: "Pull requests", actions: "Actions", checks: "Checks", statuses: "Commit statuses", workflows: "Workflows",
};
