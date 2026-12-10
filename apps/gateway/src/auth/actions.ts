// The action table (MODEL.md §2). Streams add rows here through platform-lead: one line each.

export type Role = "read" | "triage" | "write" | "maintain" | "admin";

export const ROLES: readonly Role[] = ["read", "triage", "write", "maintain", "admin"];

export const rank = (r: Role | null | undefined): number => (r ? ROLES.indexOf(r) + 1 : 0);

export const maxRole = (a: Role | null, b: Role | null): Role | null => (rank(b) > rank(a) ? b : a);

export const isRole = (v: unknown): v is Role => typeof v === "string" && (ROLES as readonly string[]).includes(v);

export interface ActionRule {
  /** The least role that may do it. */
  min: Role;
  /** Fine-grained token permissions it needs ([name, level]); empty: any token on the repo. */
  token: [string, "read" | "write"][];
  /** Needs a ref, checked against ref patterns (and, for direct writes, protection). */
  ref?: "write" | "merge" | "scope";
}

export const ACTIONS = {
  "metadata:read": { min: "read", token: [] },
  "contents:read": { min: "read", token: [["contents", "read"]] },
  "contents:write": { min: "write", token: [["contents", "write"]], ref: "write" },
  "issues:read": { min: "read", token: [["issues", "read"]] },
  "issues:write": { min: "read", token: [["issues", "write"]] },
  "issues:triage": { min: "triage", token: [["issues", "write"]] },
  "pulls:read": { min: "read", token: [["pull_requests", "read"]] },
  "pulls:write": { min: "read", token: [["pull_requests", "write"]] },
  "pulls:triage": { min: "triage", token: [["pull_requests", "write"]] },
  // A ref, when given (the target branch), must be inside the subject's ref patterns.
  "pulls:review": { min: "write", token: [["pull_requests", "write"]], ref: "scope" },
  "pulls:merge": { min: "write", token: [["contents", "write"], ["pull_requests", "write"]], ref: "merge" },
  "checks:read": { min: "read", token: [["checks", "read"]] },
  "checks:write": { min: "write", token: [["checks", "write"]] },
  "actions:read": { min: "read", token: [["actions", "read"]] },
  "actions:write": { min: "write", token: [["actions", "write"]] },
  "secrets:write": { min: "write", token: [["secrets", "write"]] },
  "hooks:admin": { min: "admin", token: [["repository_hooks", "write"]] },
  "settings:write": { min: "maintain", token: [["administration", "write"]] },
  "members:admin": { min: "admin", token: [["administration", "write"]] },
} as const satisfies Record<string, ActionRule>;

export type Action = keyof typeof ACTIONS;

export const isAction = (v: unknown): v is Action => typeof v === "string" && Object.hasOwn(ACTIONS, v);

/** Fine-grained permission names a token may carry (GitHub's names). */
export const TOKEN_PERMISSIONS = [
  "contents",
  "issues",
  "pull_requests",
  "checks",
  "actions",
  "secrets",
  "repository_hooks",
  "administration",
  "metadata",
] as const;
