// Who reaches a repository, and at what role: the one rule (MODEL.md §2), in one place.
//
// Two places decide it: `can()` (auth/can.ts) for a request, from the Repo's grants and the owner's
// view of the subject; and the Tenant Domain in SQL (tenant/reach/reach-sql.ts), over the copies
// of the same facts it keeps, for listings, feeds and who to notify. Reads a Tenant filters for a
// reader rest on the two agreeing, so the SQL is built term by term from this interface's facts
// (`Record<keyof Reach, …>` there makes a new fact without a term a type error), and
// test/tenant-reach.test.ts checks them against each other on random tenants
// (program projects/platform/notebooks/org-views-design.md, "One rule for who reads").
//
// Not here, because they aren't about reaching a repository: a job token's one repository, an
// agent's chain capping its role, token scopes, ref and path patterns. They narrow a role `can()`
// has found.
import { maxRole, type Role } from "./actions";

/** A login's membership in the organization that owns a repository. */
interface ReachMember {
  /** An owner of the organization: admin on its repositories. */
  readonly owner: boolean;
  /** The organization's base role, which every member holds. */
  readonly base: Role | null;
  /** The role each of the login's teams is granted on the repository. */
  readonly teams: readonly Role[];
}

/** The facts the rule reads, for one login and one repository. */
interface Reach {
  /** A site administrator: admin everywhere. */
  readonly siteAdmin: boolean;
  /** The login owns the repository, or is the person whose Bot owns it: admin. */
  readonly owner: boolean;
  /** For a repository an organization owns, the login's membership in it, or null. */
  readonly member: ReachMember | null;
  /** A direct grant to the login on the repository. */
  readonly direct: Role | null;
  /** The repository is public: read for anyone. */
  readonly public: boolean;
}

/** The login's role on the repository: the highest any fact gives, or null. */
function reachRole(f: Reach): Role | null {
  if (f.siteAdmin || f.owner || f.member?.owner === true) return "admin";
  let role: Role | null = f.public ? "read" : null;
  if (f.member !== null) {
    role = maxRole(role, f.member.base);
    for (const t of f.member.teams) role = maxRole(role, t);
  }
  return maxRole(role, f.direct);
}

export type { Reach, ReachMember };
export { reachRole };
