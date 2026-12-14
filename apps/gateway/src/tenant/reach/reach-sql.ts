// The reach aspect's tables (backend-sql), and the one rule (src/auth/reach.ts) as SQL over them.
//
// A row exists only while its fact holds, and the writes here keep it so:
// - removing a member removes that login's team memberships;
// - a team membership is written only for a login that is a member (both arrive on the org's own
//   ordered stream, so a membership can't overtake the member it needs);
// - removing a team removes its memberships and its grants.
// A team grant arrives on its repository's stream, which isn't ordered against the org's, so a
// grant can land after its team was removed. With no members, such a grant reaches no one, and
// team ids aren't reused, so it never comes back to life.
// So the rule's SQL reads the rows as they are: no tombstones, no `present` flags.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/tenant-domain/reach/0001-initial.sql";
import type { Reach } from "../../auth/reach";
import type { Migration } from "../../migrate";
import type * as ReachTypes from "./reach";

const reachMigrations: readonly Migration[] = [
  { aspect: "reach", version: 1, name: "initial", sql: migration0001 },
];

// ---- the rule as SQL ----

/**
 * A role column's rank, as `rank()` in auth/actions.ts counts it: 0 none, 1 read, 2 triage,
 * 3 write, 4 maintain, 5 admin. `column` is always a constant in this file.
 */
function roleRank(column: string): string {
  return (
    "CASE " +
    column +
    " WHEN 'read' THEN 1 WHEN 'triage' THEN 2 WHEN 'write' THEN 3" +
    " WHEN 'maintain' THEN 4 WHEN 'admin' THEN 5 ELSE 0 END"
  );
}

/** One fact's term: its SQL rank, and how many times it binds the login. */
interface ReachTerm {
  readonly sql: string;
  readonly logins: number;
}

/**
 * Each fact of `Reach`, as SQL valid where `r` is a `repos` row (directory aspect). A new fact
 * without a term here is a type error, and test/tenant-reach.test.ts checks every term against
 * `reachRole` on random tenants.
 */
const TERMS: Readonly<Record<keyof Reach, ReachTerm>> = {
  siteAdmin: {
    sql:
      "COALESCE((SELECT 5 FROM siteAdmins s" +
      " WHERE s.tenantId = r.tenantId AND s.login = ?), 0)",
    logins: 1,
  },
  owner: {
    // The owner itself, or the User whose Bot owns the repository.
    sql:
      "(CASE WHEN r.owner = ? THEN 5" +
      " WHEN EXISTS (SELECT 1 FROM accounts bo" +
      " JOIN accounts bu ON bu.tenantId = bo.tenantId AND bu.login = bo.botOwner AND bu.kind = 'User'" +
      " WHERE bo.tenantId = r.tenantId AND bo.login = r.owner AND bo.kind = 'Bot' AND bo.botOwner = ?)" +
      " THEN 5 ELSE 0 END)",
    logins: 2,
  },
  member: {
    // For a repository the organization owns: an owner is admin, a member holds the base role,
    // and each of the member's teams its grant.
    sql:
      "MAX(" +
      "COALESCE((SELECT CASE m.role WHEN 'owner' THEN 5 ELSE COALESCE((SELECT " +
      roleRank("b.base") +
      " FROM orgBase b WHERE b.tenantId = m.tenantId), 0) END" +
      " FROM orgMembers m" +
      " JOIN accounts o ON o.tenantId = m.tenantId AND o.login = r.owner AND o.kind = 'Organization'" +
      " WHERE m.tenantId = r.tenantId AND m.login = ?), 0), " +
      "COALESCE((SELECT MAX(" +
      roleRank("g.role") +
      ") FROM teamGrants g" +
      " JOIN teamMembers tm ON tm.tenantId = g.tenantId AND tm.teamId = g.teamId" +
      " JOIN accounts o ON o.tenantId = g.tenantId AND o.login = r.owner AND o.kind = 'Organization'" +
      " WHERE g.tenantId = r.tenantId AND g.repoId = r.repoId AND tm.login = ?), 0))",
    logins: 2,
  },
  direct: {
    sql:
      "COALESCE((SELECT " +
      roleRank("a.role") +
      " FROM access a" +
      " WHERE a.tenantId = r.tenantId AND a.repoId = r.repoId AND a.login = ?), 0)",
    logins: 1,
  },
  public: {
    sql: "(CASE WHEN r.visibility = 'public' THEN 1 ELSE 0 END)",
    logins: 0,
  },
};

/** Which facts a rank counts. */
interface ReachRankOptions {
  /**
   * Count a public repository as read. False for what a login reaches by its own standing, as
   * feeds and repository lists count it (a public repository isn't everyone's).
   */
  readonly public: boolean;
}

/** The rule's rank as SQL, and the arguments it binds for one login. */
interface ReachRank {
  readonly sql: string;
  readonly args: (login: string) => string[];
}

/** The rule's rank (0–5, `roleRank`) for the login, valid where `r` is a `repos` row. */
function reachRank(options: ReachRankOptions): ReachRank {
  const facts = (Object.keys(TERMS) as (keyof Reach)[]).filter(
    (k) => options.public || k !== "public",
  );
  const logins = facts.reduce((n, k) => n + TERMS[k].logins, 0);
  return {
    sql: "MAX(" + facts.map((k) => TERMS[k].sql).join(", ") + ")",
    args: (login) => Array.from({ length: logins }, () => login.toLowerCase()),
  };
}

// ---- writes ----

type MemberRow = ReachTypes.MemberDef & Record<string, SqlStorageValue>;
type BaseRow = ReachTypes.BaseDef & Record<string, SqlStorageValue>;
type TeamRow = ReachTypes.TeamDef & Record<string, SqlStorageValue>;
type TeamMemberRow = ReachTypes.TeamMemberRef & Record<string, SqlStorageValue>;
type TeamGrantRow = ReachTypes.TeamGrantDef & Record<string, SqlStorageValue>;
type AccessRow = ReachTypes.AccessDef & Record<string, SqlStorageValue>;
type SiteAdminRow = ReachTypes.SiteAdminRef & Record<string, SqlStorageValue>;

function putMember(
  sql: SqlStorage,
  member: ReachTypes.MemberDef,
): ReachTypes.MemberDef {
  return sql
    .exec<MemberRow>(
      "INSERT INTO orgMembers (tenantId, login, role) VALUES (?, ?, ?) " +
        "ON CONFLICT (tenantId, login) DO UPDATE SET role = excluded.role " +
        "RETURNING tenantId, login, role",
      member.tenantId,
      member.login.toLowerCase(),
      member.role,
    )
    .one();
}

/** Remove a member, and with it every team membership it held. */
function removeMember(
  sql: SqlStorage,
  member: ReachTypes.MemberRef,
): ReachTypes.MemberDef | undefined {
  const login = member.login.toLowerCase();
  sql
    .exec(
      "DELETE FROM teamMembers WHERE tenantId = ? AND login = ? " +
        "RETURNING tenantId, teamId, login",
      member.tenantId,
      login,
    )
    .toArray();
  return sql
    .exec<MemberRow>(
      "DELETE FROM orgMembers WHERE tenantId = ? AND login = ? " +
        "RETURNING tenantId, login, role",
      member.tenantId,
      login,
    )
    .toArray()[0];
}

function putBase(
  sql: SqlStorage,
  base: ReachTypes.BaseDef,
): ReachTypes.BaseDef {
  return sql
    .exec<BaseRow>(
      "INSERT INTO orgBase (tenantId, base) VALUES (?, ?) " +
        "ON CONFLICT (tenantId) DO UPDATE SET base = excluded.base " +
        "RETURNING tenantId, base",
      base.tenantId,
      base.base,
    )
    .one();
}

function putTeam(
  sql: SqlStorage,
  team: ReachTypes.TeamDef,
): ReachTypes.TeamDef {
  return sql
    .exec<TeamRow>(
      "INSERT INTO teams (tenantId, teamId, slug) VALUES (?, ?, ?) " +
        "ON CONFLICT (tenantId, teamId) DO UPDATE SET slug = excluded.slug " +
        "RETURNING tenantId, teamId, slug",
      team.tenantId,
      team.teamId,
      team.slug,
    )
    .one();
}

/** Remove a team, and with it its memberships and its grants. */
function removeTeam(
  sql: SqlStorage,
  team: ReachTypes.TeamRef,
): ReachTypes.TeamDef | undefined {
  sql
    .exec(
      "DELETE FROM teamMembers WHERE tenantId = ? AND teamId = ? " +
        "RETURNING tenantId, teamId, login",
      team.tenantId,
      team.teamId,
    )
    .toArray();
  sql
    .exec(
      "DELETE FROM teamGrants WHERE tenantId = ? AND teamId = ? " +
        "RETURNING tenantId, repoId, teamId, role",
      team.tenantId,
      team.teamId,
    )
    .toArray();
  return sql
    .exec<TeamRow>(
      "DELETE FROM teams WHERE tenantId = ? AND teamId = ? " +
        "RETURNING tenantId, teamId, slug",
      team.tenantId,
      team.teamId,
    )
    .toArray()[0];
}

/**
 * Add a login to a team, only while it is a member of the organization: the row, also when it was
 * there already (a replayed delivery; the no-op update makes RETURNING answer for it). Undefined
 * only when refused: the login isn't a member.
 */
function putTeamMember(
  sql: SqlStorage,
  member: ReachTypes.TeamMemberRef,
): ReachTypes.TeamMemberRef | undefined {
  return sql
    .exec<TeamMemberRow>(
      "INSERT INTO teamMembers (tenantId, teamId, login) " +
        "SELECT ?, ?, ? WHERE EXISTS " +
        "(SELECT 1 FROM orgMembers WHERE tenantId = ? AND login = ?) " +
        "ON CONFLICT (tenantId, teamId, login) DO UPDATE SET login = excluded.login " +
        "RETURNING tenantId, teamId, login",
      member.tenantId,
      member.teamId,
      member.login.toLowerCase(),
      member.tenantId,
      member.login.toLowerCase(),
    )
    .toArray()[0];
}

function removeTeamMember(
  sql: SqlStorage,
  member: ReachTypes.TeamMemberRef,
): ReachTypes.TeamMemberRef | undefined {
  return sql
    .exec<TeamMemberRow>(
      "DELETE FROM teamMembers WHERE tenantId = ? AND teamId = ? AND login = ? " +
        "RETURNING tenantId, teamId, login",
      member.tenantId,
      member.teamId,
      member.login.toLowerCase(),
    )
    .toArray()[0];
}

function putTeamGrant(
  sql: SqlStorage,
  grant: ReachTypes.TeamGrantDef,
): ReachTypes.TeamGrantDef {
  return sql
    .exec<TeamGrantRow>(
      "INSERT INTO teamGrants (tenantId, repoId, teamId, role) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (tenantId, repoId, teamId) DO UPDATE SET role = excluded.role " +
        "RETURNING tenantId, repoId, teamId, role",
      grant.tenantId,
      grant.repoId,
      grant.teamId,
      grant.role,
    )
    .one();
}

function removeTeamGrant(
  sql: SqlStorage,
  grant: ReachTypes.TeamGrantRef,
): ReachTypes.TeamGrantDef | undefined {
  return sql
    .exec<TeamGrantRow>(
      "DELETE FROM teamGrants WHERE tenantId = ? AND repoId = ? AND teamId = ? " +
        "RETURNING tenantId, repoId, teamId, role",
      grant.tenantId,
      grant.repoId,
      grant.teamId,
    )
    .toArray()[0];
}

function putAccess(
  sql: SqlStorage,
  access: ReachTypes.AccessDef,
): ReachTypes.AccessDef {
  return sql
    .exec<AccessRow>(
      "INSERT INTO access (tenantId, repoId, login, role) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (tenantId, repoId, login) DO UPDATE SET role = excluded.role " +
        "RETURNING tenantId, repoId, login, role",
      access.tenantId,
      access.repoId,
      access.login.toLowerCase(),
      access.role,
    )
    .one();
}

function removeAccess(
  sql: SqlStorage,
  access: ReachTypes.AccessRef,
): ReachTypes.AccessDef | undefined {
  return sql
    .exec<AccessRow>(
      "DELETE FROM access WHERE tenantId = ? AND repoId = ? AND login = ? " +
        "RETURNING tenantId, repoId, login, role",
      access.tenantId,
      access.repoId,
      access.login.toLowerCase(),
    )
    .toArray()[0];
}

function putSiteAdmin(
  sql: SqlStorage,
  admin: ReachTypes.SiteAdminRef,
): ReachTypes.SiteAdminRef {
  return sql
    .exec<SiteAdminRow>(
      "INSERT INTO siteAdmins (tenantId, login) VALUES (?, ?) " +
        "ON CONFLICT (tenantId, login) DO UPDATE SET login = excluded.login " +
        "RETURNING tenantId, login",
      admin.tenantId,
      admin.login.toLowerCase(),
    )
    .one();
}

function removeSiteAdmin(
  sql: SqlStorage,
  admin: ReachTypes.SiteAdminRef,
): ReachTypes.SiteAdminRef | undefined {
  return sql
    .exec<SiteAdminRow>(
      "DELETE FROM siteAdmins WHERE tenantId = ? AND login = ? " +
        "RETURNING tenantId, login",
      admin.tenantId,
      admin.login.toLowerCase(),
    )
    .toArray()[0];
}

export type { ReachRank as Rank, ReachRankOptions as RankOptions };
export {
  reachMigrations as migrations,
  reachRank as rank,
  putMember,
  removeMember,
  putBase,
  putTeam,
  removeTeam,
  putTeamMember,
  removeTeamMember,
  putTeamGrant,
  removeTeamGrant,
  putAccess,
  removeAccess,
  putSiteAdmin,
  removeSiteAdmin,
};
