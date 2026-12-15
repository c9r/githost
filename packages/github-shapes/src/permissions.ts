// GitHub's repository roles and its `permissions` object (docs/api/v3.md). The role names are
// GitHub's vocabulary, so they live here; the Domains that grant roles import them.

/** A repository role, least first. */
export type Role = "read" | "triage" | "write" | "maintain" | "admin";

export const ROLES: readonly Role[] = [
  "read",
  "triage",
  "write",
  "maintain",
  "admin",
];

/** A role's place in ROLES, 1-based; 0 for no role. */
export const rank = (r: Role | null | undefined): number =>
  r === null || r === undefined ? 0 : ROLES.indexOf(r) + 1;

export const isRole = (v: unknown): v is Role =>
  typeof v === "string" && (ROLES as readonly string[]).includes(v);

/** GitHub's `permissions` object on a repository. */
export interface Permissions {
  admin: boolean;
  maintain: boolean;
  push: boolean;
  triage: boolean;
  pull: boolean;
}

/** The caller's `permissions`, from their role on the repository (null: none). */
export function permissionsOf(role: Role | null): Permissions {
  const r = rank(role);
  return {
    admin: r >= rank("admin"),
    maintain: r >= rank("maintain"),
    push: r >= rank("write"),
    triage: r >= rank("triage"),
    pull: r >= rank("read"),
  };
}
