// What the signed-in viewer may do in a repository, for deciding which controls to show. The
// gateway enforces every action again (can() in apps/gateway/src/auth); this only keeps the UI
// from offering what will be refused. Pages never compare roles themselves: they ask here.
//
// Reads the repository's `permissions` ({admin, maintain, push, triage, pull}, GitHub's shape)
// when the API sends it, and falls back to today's `role` otherwise.
//
// Repository-level abilities only. Whether the viewer may act on one issue or pull request
// (edit it, close it as its author, merge despite a check) is the API's answer on the object:
// collab sends `viewer: { can_*, reasons }` on issues and PRs. Use that, not this, for those.
import type { RepoPermissions } from "./api";

/** Actions as in platform's model (projects/platform/MODEL.md §2), the ones the UI gates. */
export type RepoAction =
  | "metadata:read"
  | "contents:read"
  | "contents:write"
  | "issues:write"
  | "issues:triage"
  | "pulls:write"
  | "pulls:triage"
  | "pulls:review"
  | "pulls:merge"
  | "actions:write"
  | "secrets:write"
  | "settings:write"
  | "rules:admin"
  | "members:admin"
  /** Delete the repository (and, later, rename, transfer, change visibility). */
  | "administration:write";

type Level = keyof RepoPermissions;
const NEEDS: Record<RepoAction, Level> = {
  "metadata:read": "pull",
  "contents:read": "pull",
  "contents:write": "push",
  "issues:write": "pull",
  "issues:triage": "triage",
  "pulls:write": "pull",
  "pulls:triage": "triage",
  "pulls:review": "push",
  "pulls:merge": "push",
  "actions:write": "push",
  "secrets:write": "push",
  "settings:write": "maintain",
  "rules:admin": "admin",
  "members:admin": "admin",
  "administration:write": "admin",
};

/** Today's roles (reader / writer / admin) and the model's (read … admin), as permissions. */
const ORDER: Level[] = ["pull", "triage", "push", "maintain", "admin"];
const ROLE_LEVEL: Record<string, Level> = {
  reader: "pull",
  read: "pull",
  triage: "triage",
  writer: "push",
  write: "push",
  maintain: "maintain",
  admin: "admin",
};

export function permissionsOf(repo: {
  permissions?: RepoPermissions | null | undefined;
  role?: string | null | undefined;
}): RepoPermissions {
  if (repo.permissions !== undefined && repo.permissions !== null)
    return repo.permissions;
  const level =
    repo.role !== undefined && repo.role !== null && repo.role !== ""
      ? ROLE_LEVEL[repo.role]
      : undefined;
  const n = level !== undefined ? ORDER.indexOf(level) : -1;
  return {
    pull: n >= 0,
    triage: n >= 1,
    push: n >= 2,
    maintain: n >= 3,
    admin: n >= 4,
  };
}

/**
 * Whether to offer `action` to the viewer in `repo` (a RepoDetail, a RepoSummary, or the
 * repository header's context). For ref-specific pushes, also check the ref's `viewerCanPush`.
 *
 * @example {viewerCan(repo, "pulls:merge") && <Button variant="primary">Merge</Button>}
 */
export function viewerCan(
  repo: {
    permissions?: RepoPermissions | null | undefined;
    role?: string | null;
  },
  action: RepoAction,
): boolean {
  return permissionsOf(repo)[NEEDS[action]];
}

/** Whether the viewer may push to this ref directly: the ref's own answer when given. */
export function viewerCanPushRef(
  repo: {
    permissions?: RepoPermissions | null | undefined;
    role?: string | null;
  },
  ref: {
    protected?: boolean | undefined;
    viewerCanPush?: boolean | undefined;
  },
): boolean {
  if (typeof ref.viewerCanPush === "boolean") return ref.viewerCanPush;
  return ref.protected !== true && viewerCan(repo, "contents:write");
}
