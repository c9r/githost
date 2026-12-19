// Who may reach a repository, as the Access page and People name it: GitHub's five roles, a
// direct collaborator with the refs its writes are limited to (the agent scoping), a team's
// grant, and their words. lib/repo/access.ts reads and changes them on the Tenant.

/** GitHub's five repository roles, as the API's `permission` takes them. */
export const PERMISSIONS = [
  { key: "pull", label: "Read", hint: "clone, fetch, comment" },
  {
    key: "triage",
    label: "Triage",
    hint: "and manage issues and pull requests",
  },
  { key: "push", label: "Write", hint: "and push" },
  {
    key: "maintain",
    label: "Maintain",
    hint: "and manage settings, short of access",
  },
  { key: "admin", label: "Admin", hint: "everything, access included" },
] as const;
export type Permission = (typeof PERMISSIONS)[number]["key"];

export interface Collaborator {
  login: string;
  type: "User" | "Bot";
  permission: Permission;
  /** Given access here itself; not for an agent that only acts with its maker's. */
  direct: boolean;
  /** Writes limited to refs matching these; null: every ref. */
  refPatterns: string[] | null;
  /** Writes limited to these folders ("docs/") and files ("AGENTS.md"); null: every path. */
  paths: string[] | null;
  /** An agent's chain caps what it does here (V2): who, and their role (null: no access). */
  limitedBy: {
    login: string;
    type: "User" | "Bot";
    permission: Permission | null;
  } | null;
  /** An agent another agent made, acting with that agent's role here: the maker's login. */
  maker: string | null;
}
export interface RepoTeam {
  slug: string;
  name: string;
  permission: Permission;
}

/**
 * A ref pattern a writer is limited to, in words: `refs/heads/agents/builder-7/**` is "branches
 * under agents/builder-7/", `refs/heads/main` is "the main branch", tags likewise. A pattern of
 * another shape is shown as written.
 */
export function refLimitWords(p: string): string {
  const m = /^refs\/(heads|tags)\/(.*)$/.exec(p);
  if (m === null) return p;
  const kind = m[1] === "heads" ? "branch" : "tag";
  const rest = m[2] ?? "";
  const under = /^(.*\/)\*{1,2}$/.exec(rest);
  if (under !== null)
    return `${kind === "branch" ? "branches" : "tags"} under ${under[1]}`;
  if (rest === "*" || rest === "**") return `any ${kind}`;
  return `the ${rest} ${kind}`;
}

/** The API's `owner/name` for a page's repository handle (acceptance's are bare names). */
export const fullName = (repo: string) =>
  repo.includes("/") ? repo : `acceptance/${repo}`;

const ROLE: Record<string, Permission> = {
  read: "pull",
  reader: "pull",
  pull: "pull",
  triage: "triage",
  write: "push",
  writer: "push",
  push: "push",
  maintain: "maintain",
  admin: "admin",
};
/** A role or permission name, from either API, as a Permission. */
export const toPermission = (role: string | null | undefined): Permission =>
  ROLE[role ?? ""] ?? "pull";
export const permissionLabel = (p: Permission) =>
  PERMISSIONS.find((x) => x.key === p)?.label ?? p;

/** Folders and files, one per line (a path may hold a space or a comma); empty → null (every path). */
export function parsePaths(text: string): string[] | null {
  const list = text
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : null;
}

/** "refs/heads/agent/*, refs/tags/v*" or one per line → patterns; empty → null (every ref). */
export function parsePatterns(text: string): string[] | null {
  const list = text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : null;
}
