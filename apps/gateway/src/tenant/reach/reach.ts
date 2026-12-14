// The reach aspect's types (backend-types): the facts the one rule reads (src/auth/reach.ts), as
// a Tenant keeps them. Logins are lowercased. A row exists only while its fact holds.
import type { Role } from "../../auth/actions";

/** A login's membership in the Tenant's organization. */
interface ReachMemberRef {
  readonly tenantId: number;
  readonly login: string;
}

interface ReachMemberDef extends ReachMemberRef {
  readonly role: ReachMemberRole;
}

/** An organization owner, or any other member. */
type ReachMemberRole = "owner" | "member";

/** The organization's base role, which every member holds (null: none). */
interface ReachBaseDef {
  readonly tenantId: number;
  readonly base: Role | null;
}

/** A team in the Tenant's organization. */
interface ReachTeamRef {
  readonly tenantId: number;
  readonly teamId: number;
}

interface ReachTeamDef extends ReachTeamRef {
  readonly slug: string;
}

/** A login's membership in a team. */
interface ReachTeamMemberRef extends ReachTeamRef {
  readonly login: string;
}

/** A team's grant on a repository. */
interface ReachTeamGrantRef extends ReachTeamRef {
  readonly repoId: number;
}

interface ReachTeamGrantDef extends ReachTeamGrantRef {
  readonly role: Role;
}

/** A direct grant to a login on a repository. */
interface ReachAccessRef {
  readonly tenantId: number;
  readonly repoId: number;
  readonly login: string;
}

interface ReachAccessDef extends ReachAccessRef {
  readonly role: Role;
}

/** A site administrator (the acceptance tenant only). */
interface ReachSiteAdminRef {
  readonly tenantId: number;
  readonly login: string;
}

export type {
  ReachMemberRef as MemberRef,
  ReachMemberDef as MemberDef,
  ReachMemberRole as MemberRole,
  ReachBaseDef as BaseDef,
  ReachTeamRef as TeamRef,
  ReachTeamDef as TeamDef,
  ReachTeamMemberRef as TeamMemberRef,
  ReachTeamGrantRef as TeamGrantRef,
  ReachTeamGrantDef as TeamGrantDef,
  ReachAccessRef as AccessRef,
  ReachAccessDef as AccessDef,
  ReachSiteAdminRef as SiteAdminRef,
};
