// The reach aspect's tables (backend-sql), and the one rule (the gateway's auth/reach.ts) as SQL
// over them, keyed by account id. Copied from Tenant piece 1 (tenant/reach/reach-sql.ts), rekeyed:
// one object is one Tenant, so no tenant column; site administrators ride in auth's seal, so no
// siteAdmin term.
//
// A row exists only while its fact holds, and the writes here keep it so: removing a member
// removes their team memberships; a team membership is written only for a member; removing a team
// removes its memberships and grants; removing a repository removes its grants (directory-sql.ts).
// So the rule's SQL reads the rows as they are: no tombstones, no `present` flags.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/reach/0001-reach.sql";
import migration0002 from "../../../migrations/reach/0002-agent-grants.sql";
import migration0003 from "../../../migrations/reach/0003-lists.sql";
import migration0004 from "../../../migrations/reach/0004-counts.sql";
import migration0005 from "../../../migrations/reach/0005-member-logins.sql";
import migration0006 from "../../../migrations/reach/0006-people-logins.sql";
import migration0007 from "../../../migrations/reach/0007-invitation-limits.sql";
import migration0008 from "../../../migrations/reach/0008-agent-homes.sql";
import migration0009 from "../../../migrations/reach/0009-users.sql";
import migration0010 from "../../../migrations/reach/0010-team-ids.sql";
import migration0011 from "../../../migrations/reach/0011-invitations-made.sql";
import migration0012 from "../../../migrations/reach/0012-role-askers.sql";
import migration0013 from "../../../migrations/reach/0013-agents-made.sql";
import migration0014 from "../../../migrations/reach/0014-agent-stops.sql";
import migration0015 from "../../../migrations/reach/0015-agent-keys.sql";
import migration0016 from "../../../migrations/reach/0016-audit.sql";
import migration0017 from "../../../migrations/reach/0017-agent-resumed.sql";
import migration0018 from "../../../migrations/reach/0018-made-repos.sql";
import migration0019 from "../../../migrations/reach/0019-maker-only.sql";
import migration0020 from "../../../migrations/reach/0020-chain-roles.sql";
import migration0021 from "../../../migrations/reach/0021-askers-in-memory.sql";
import migration0022 from "../../../migrations/reach/0022-team-maintainers.sql";
import roleGivers0001 from "../../../migrations/role-givers/0001-role-givers.sql";
import { AGENT_IDS, isAgentId } from "@githost/directory/read";
import type { Migration } from "@githost/lib/migrate";
import type * as Reach from "./reach.ts";

const reachMigrations: readonly Migration[] = [
  { aspect: "reach", version: 1, name: "reach", sql: migration0001 },
  { aspect: "reach", version: 2, name: "agent-grants", sql: migration0002 },
  { aspect: "reach", version: 3, name: "lists", sql: migration0003 },
  { aspect: "reach", version: 4, name: "counts", sql: migration0004 },
  { aspect: "reach", version: 5, name: "member-logins", sql: migration0005 },
  { aspect: "reach", version: 6, name: "people-logins", sql: migration0006 },
  {
    aspect: "reach",
    version: 7,
    name: "invitation-limits",
    sql: migration0007,
  },
  { aspect: "reach", version: 8, name: "agent-homes", sql: migration0008 },
  { aspect: "reach", version: 9, name: "users", sql: migration0009 },
  { aspect: "reach", version: 10, name: "team-ids", sql: migration0010 },
  {
    aspect: "reach",
    version: 11,
    name: "invitations-made",
    sql: migration0011,
  },
  { aspect: "reach", version: 12, name: "role-askers", sql: migration0012 },
  { aspect: "reach", version: 13, name: "agents-made", sql: migration0013 },
  { aspect: "reach", version: 14, name: "agent-stops", sql: migration0014 },
  { aspect: "reach", version: 15, name: "agent-keys", sql: migration0015 },
  // After the audit log's own (tenant-domain.ts MIGRATIONS): its triggers write there.
  { aspect: "reach", version: 16, name: "audit", sql: migration0016 },
  { aspect: "reach", version: 17, name: "agent-resumed", sql: migration0017 },
  { aspect: "reach", version: 18, name: "made-repos", sql: migration0018 },
  { aspect: "reach", version: 19, name: "maker-only", sql: migration0019 },
  { aspect: "reach", version: 20, name: "chain-roles", sql: migration0020 },
  {
    aspect: "reach",
    version: 21,
    name: "askers-in-memory",
    sql: migration0021,
  },
  {
    aspect: "reach",
    version: 22,
    name: "team-maintainers",
    sql: migration0022,
  },
  // After the audit log's and reach's own: it adds to `access` and reads the log.
  {
    aspect: "role-givers",
    version: 1,
    name: "role-givers",
    sql: roleGivers0001,
  },
];

const RANKED: readonly Reach.Role[] = [
  "read",
  "triage",
  "write",
  "maintain",
  "admin",
];

/** A role's rank: 0 none, 1 read … 5 admin. */
function rankOf(role: Reach.Role | null): number {
  return role === null ? 0 : RANKED.indexOf(role) + 1;
}

/** The role a rank stands for, or null for 0. */
function roleAt(rank: number): Reach.Role | null {
  return rank <= 0 ? null : (RANKED[Math.min(rank, 5) - 1] ?? null);
}

// ---- the rule as SQL ----

/** A role column's rank, as rankOf counts it. `column` is always a constant in this file. */
function roleRank(column: string): string {
  return (
    "CASE " +
    column +
    " WHEN 'read' THEN 1 WHEN 'triage' THEN 2 WHEN 'write' THEN 3" +
    " WHEN 'maintain' THEN 4 WHEN 'admin' THEN 5 ELSE 0 END"
  );
}

/** One fact's term: its SQL rank where `r` is a `repos` row, and how many times it binds the account. */
interface ReachTerm {
  readonly sql: string;
  readonly binds: number;
}

type Fact = "owner" | "member" | "direct" | "public";

const TERMS: Readonly<Record<Fact, ReachTerm>> = {
  owner: {
    // The owner itself, or the person whose agent owns the repository, as main's can() has it. An
    // owner's agent holds no role from ownership: it holds what it's granted (rev-authority's A-339;
    // docs/using/agents.md).
    sql:
      "(CASE WHEN r.owner_id = ? THEN 5" +
      " WHEN EXISTS (SELECT 1 FROM accounts bo" +
      " JOIN accounts bu ON bu.account_id = bo.owner_id AND bu.kind = 'User'" +
      " WHERE bo.account_id = r.owner_id AND bo.kind = 'Bot' AND bo.owner_id = ?)" +
      " THEN 5 ELSE 0 END)",
    binds: 2,
  },
  member: {
    // For a repository the organization owns: an owner is admin, a member holds the base role,
    // and each of the member's teams its grant.
    sql:
      "MAX(" +
      "COALESCE((SELECT CASE m.role WHEN 'owner' THEN 5 ELSE COALESCE((SELECT " +
      roleRank("b.role") +
      " FROM base b WHERE b.id = 1), 0) END" +
      " FROM members m" +
      " JOIN accounts o ON o.account_id = r.owner_id AND o.kind = 'Organization'" +
      " WHERE m.account_id = ?), 0), " +
      "COALESCE((SELECT MAX(" +
      roleRank("g.role") +
      ") FROM team_grants g" +
      " JOIN team_members tm ON tm.team_id = g.team_id" +
      " JOIN accounts o ON o.account_id = r.owner_id AND o.kind = 'Organization'" +
      " WHERE g.repo_id = r.repo_id AND tm.account_id = ?), 0))",
    binds: 2,
  },
  direct: {
    sql:
      "COALESCE((SELECT " +
      roleRank("a.role") +
      " FROM access a WHERE a.repo_id = r.repo_id AND a.account_id = ?), 0)",
    binds: 1,
  },
  public: {
    sql: "(CASE WHEN r.visibility = 'public' THEN 1 ELSE 0 END)",
    binds: 0,
  },
};

/** Which facts a rank counts. */
interface RankOptions {
  /**
   * Count a public repository as read. False for what an account reaches by its own standing, as
   * feeds and repository lists count it (a public repository isn't everyone's).
   */
  readonly public: boolean;
  /** Count a direct grant. False for "the other sources", which decide whether a grant narrows. */
  readonly direct: boolean;
}

/** The rule's rank as SQL, and the arguments it binds for one account. */
interface Rank {
  readonly sql: string;
  readonly args: (accountId: number) => number[];
}

function reachRank(options: RankOptions): Rank {
  const facts = (["owner", "member", "direct", "public"] as const).filter(
    (k) =>
      (options.public || k !== "public") && (options.direct || k !== "direct"),
  );
  const binds = facts.reduce((n, k) => n + TERMS[k].binds, 0);
  return {
    sql: "MAX(" + facts.map((k) => TERMS[k].sql).join(", ") + ")",
    args: (accountId) => Array.from({ length: binds }, () => accountId),
  };
}

/** A rank as SQL over a `repos` row `r`, bound: what a list selects per row. */
interface RankSql {
  readonly sql: string;
  /** Ids, and a list of them as JSON where one bind stands for several. */
  readonly args: readonly (number | string)[];
}

/** A link that limits nothing: above every role's rank. */
const NO_LIMIT = 6;

/**
 * Whether link `i` of `accounts` (a principal, then its chain) acts with its maker's role: an agent
 * another agent made. What a person makes holds only what it's given.
 */
const inherits = (accounts: readonly number[], i: number): boolean => {
  const maker = accounts[i + 1];
  return maker !== undefined && isAgentId(maker);
};

/**
 * An organization's agent homed here, in a repository the organization owns: its grant is its role
 * there (platform-lead's decision: a second wall, a role beside the grant, is one too many; the
 * grant is the narrower, audited one, and whoever gave it had to hold it). It binds the account
 * once.
 */
const GRANTED_HERE =
  "EXISTS (SELECT 1 FROM agent_grants ga" +
  " JOIN accounts aa ON aa.account_id = ga.account_id AND aa.kind = 'Bot' AND aa.owner_id = r.owner_id" +
  " JOIN accounts ao ON ao.account_id = r.owner_id AND ao.kind = 'Organization'" +
  " WHERE ga.account_id = ?)";

/**
 * The rank an agent's grant here gives on `r` (it binds the account once): none where it doesn't
 * name the repository; admin with administration: write; write with any write; else read. An agent
 * with no grant (NULL limits) reads what the organization's members read under its base role, and
 * nothing more (product-head): whoever left it unset meant its roles to be the limit, never that it
 * has none. The grant's scopes still decide each act (repo/can.ts); this is only the role they act
 * within, and its chain caps it.
 */
const GRANT_RANK =
  "COALESCE((SELECT CASE WHEN g.limits IS NULL THEN MIN(1, COALESCE((SELECT " +
  roleRank("b.role") +
  " FROM base b WHERE b.id = 1), 0))" +
  " WHEN NOT (json_extract(g.limits, '$.repos') = 'all'" +
  " OR EXISTS (SELECT 1 FROM json_each(g.limits, '$.repos') j WHERE j.value = r.repo_id)) THEN 0" +
  " WHEN json_extract(g.limits, '$.scopes.administration') = 'write' THEN 5" +
  " WHEN EXISTS (SELECT 1 FROM json_each(g.limits, '$.scopes') s WHERE s.value = 'write') THEN 3" +
  " ELSE 1 END FROM agent_grants g WHERE g.account_id = ?), 0)";

/**
 * One link's rank where `r` is a `repos` row. An organization's agent in its organization's
 * repositories has its grant's (GRANT_RANK), however it was made, and none shut out. Otherwise, an
 * agent that an agent made needs no role of its own: with none, it doesn't lower its maker's, which
 * the chain's next link gives. With one, it counts as anyone's (the lower wins); shut out of the
 * repository, it has none, whatever its maker has.
 */
function linkRank(
  accounts: readonly number[],
  i: number,
  options: RankOptions,
): RankSql {
  const id = accounts[i] ?? 0;
  const other = otherLinkRank(accounts, i, options);
  if (!isAgentId(id)) return other;
  return {
    sql:
      "(CASE WHEN " +
      GRANTED_HERE +
      " THEN (CASE WHEN EXISTS (SELECT 1 FROM shut_out so WHERE so.repo_id = r.repo_id" +
      " AND so.account_id = ?) THEN " +
      (options.public ? TERMS.public.sql : "0") +
      " ELSE " +
      (options.public
        ? "MAX(" + GRANT_RANK + ", " + TERMS.public.sql + ")"
        : GRANT_RANK) +
      " END) ELSE " +
      other.sql +
      " END)",
    args: [id, id, id, ...other.args],
  };
}

/** A link's rank as it is for any account but an organization's agent in its own repositories. */
function otherLinkRank(
  accounts: readonly number[],
  i: number,
  options: RankOptions,
): RankSql {
  const id = accounts[i] ?? 0;
  if (!inherits(accounts, i)) {
    const rank = reachRank(options);
    return { sql: rank.sql, args: rank.args(id) };
  }
  // Public reach alone is no role: it's neither counted as one here, nor lost with one.
  const own = reachRank({ public: false, direct: true });
  return {
    sql:
      "(CASE WHEN EXISTS (SELECT 1 FROM shut_out so WHERE so.repo_id = r.repo_id" +
      " AND so.account_id = ?) THEN " +
      (options.public ? TERMS.public.sql : "0") +
      " ELSE COALESCE(NULLIF(" +
      own.sql +
      ", 0), " +
      String(NO_LIMIT) +
      ") END)",
    args: [id, ...own.args(id)],
  };
}

/**
 * Link `i` as the lowest-over-chain rule counts it. An organization's agent above, in the
 * organization's repositories, caps nothing (#105). An agent above an agent of the chain that made
 * the repository (agent_made_repos) neither raises nor lowers the rank there: a chain answers for
 * an agent, it doesn't own what the agent makes (product-head), so the maker keeps what it made
 * whatever the agents above it reach. The person at the chain's root still caps it, so an agent
 * whose person leaves loses what it made too (rev-auth).
 */
function chainLinkRank(
  accounts: readonly number[],
  i: number,
  options: RankOptions,
): RankSql {
  const id = accounts[i] ?? 0;
  const below = accounts.slice(0, i).filter(isAgentId);
  if (!isAgentId(id) || below.length === 0)
    return linkRank(accounts, i, options);
  // An agent above whose grant is its role here (GRANTED_HERE) caps nothing: grants don't nest
  // (#105), so the agent's own grant and the person at the root decide, and a person's choice
  // reaches the agents below as their own grants (auth's tree narrow).
  const other = otherLinkRank(accounts, i, options);
  return {
    sql:
      "(CASE WHEN " +
      GRANTED_HERE +
      " THEN " +
      String(NO_LIMIT) +
      // The agents below, one bind (DO SQL binds 100 at most, and a chain has MAX_CHAIN links).
      " WHEN EXISTS (SELECT 1 FROM agent_made_repos m WHERE m.repo_id = r.repo_id" +
      " AND m.agent_id IN (SELECT value FROM json_each(?))) THEN " +
      String(NO_LIMIT) +
      " ELSE " +
      other.sql +
      " END)",
    args: [id, JSON.stringify(below), ...other.args],
  };
}

/**
 * The lowest rank over a principal and each link of its chain, as SQL over a `repos` row `r` (a
 * list computes it per row). One account's is its own rank; MIN over several is SQLite's scalar
 * MIN, which a single argument would make an aggregate.
 */
function lowestRank(
  accounts: readonly number[],
  options: RankOptions,
): RankSql {
  const links = accounts.map((_, i) => chainLinkRank(accounts, i, options));
  const args = links.flatMap((l) => l.args);
  const [only] = links;
  if (only !== undefined && links.length === 1) return only;
  return { sql: "MIN(" + links.map((l) => l.sql).join(", ") + ")", args };
}

/** A signed-out reader's rank: read on a public repository, nothing else. */
const PUBLIC_RANK: RankSql = { sql: TERMS.public.sql, args: [] };

/** An account's own rank on one repository (0 when the repository isn't here). */
function rankOn(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  options: RankOptions,
): number {
  return chainRankOn(sql, repoId, [accountId], options);
}

/** A signed-out reader's rank on one repository: read when it's public, else 0 (0 when it isn't here). */
function publicRankOn(sql: SqlStorage, repoId: number): number {
  const row = sql
    .exec<{ readonly rank: number }>(
      "SELECT " + PUBLIC_RANK.sql + " AS rank FROM repos r WHERE r.repo_id = ?",
      repoId,
    )
    .toArray()[0];
  return row?.rank ?? 0;
}

/** The lowest rank over a principal and its chain on one repository (0 when it isn't here). */
function chainRankOn(
  sql: SqlStorage,
  repoId: number,
  accounts: readonly number[],
  options: RankOptions,
): number {
  const rank = lowestRank(accounts, options);
  const row = sql
    .exec<{ readonly rank: number }>(
      "SELECT " + rank.sql + " AS rank FROM repos r WHERE r.repo_id = ?",
      ...rank.args,
      repoId,
    )
    .toArray()[0];
  return row?.rank ?? 0;
}

/** Shut an agent out of a repository, whatever its maker's role there; whether it wasn't already. */
function shutOut(sql: SqlStorage, repoId: number, accountId: number): boolean {
  return (
    sql
      .exec(
        "INSERT INTO shut_out (repo_id, account_id) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING repo_id",
        repoId,
        accountId,
      )
      .toArray().length > 0
  );
}

function isShutOut(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 AS found FROM shut_out WHERE repo_id = ? AND account_id = ?",
        repoId,
        accountId,
      )
      .toArray().length > 0
  );
}

/** A page of who is shut out of a repository, by account id. */
function listShutOut(
  sql: SqlStorage,
  repoId: number,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly accountId: number }>(
      "SELECT account_id AS accountId FROM shut_out WHERE repo_id = ? AND account_id > ? " +
        "ORDER BY account_id LIMIT ?",
      repoId,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/** Whether an agent is shut out of any repository here. */
function isShutOutAnywhere(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 AS found FROM shut_out WHERE account_id = ? LIMIT 1",
        accountId,
      )
      .toArray().length > 0
  );
}

// ---- members and base ----

type MemberRow = {
  readonly accountId: number;
  readonly role: Reach.MemberRole;
};

function putMember(
  sql: SqlStorage,
  accountId: number,
  role: Reach.MemberRole,
): MemberRow {
  return sql
    .exec<MemberRow>(
      "INSERT INTO members (account_id, role) VALUES (?, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET role = excluded.role " +
        "RETURNING account_id AS accountId, role",
      accountId,
      role,
    )
    .one();
}

/** Remove a member, and with it every team membership they held. */
function removeMember(
  sql: SqlStorage,
  accountId: number,
): MemberRow | undefined {
  sql
    .exec(
      "DELETE FROM team_members WHERE account_id = ? RETURNING team_id",
      accountId,
    )
    .toArray();
  return sql
    .exec<MemberRow>(
      "DELETE FROM members WHERE account_id = ? RETURNING account_id AS accountId, role",
      accountId,
    )
    .toArray()[0];
}

/** A person's own agents that are members here: they leave when the person does. */
function memberAgentsOf(sql: SqlStorage, ownerId: number): number[] {
  return sql
    .exec<{ readonly accountId: number }>(
      "SELECT m.account_id AS accountId FROM members m " +
        "JOIN agent_homes h ON h.account_id = m.account_id WHERE h.home_id = ?",
      ownerId,
    )
    .toArray()
    .map((r) => r.accountId);
}

function selectMember(
  sql: SqlStorage,
  accountId: number,
): MemberRow | undefined {
  return sql
    .exec<MemberRow>(
      "SELECT account_id AS accountId, role FROM members WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
}

/** Members by account id after `after`; with a role, only those holding it (members_by_role). */
function listMembers(
  sql: SqlStorage,
  after: number,
  limit: number,
  role: Reach.MemberRole | null,
  skip = 0,
): MemberRow[] {
  if (role !== null)
    return sql
      .exec<MemberRow>(
        "SELECT account_id AS accountId, role FROM members WHERE role = ? AND account_id > ? " +
          "ORDER BY account_id LIMIT ? OFFSET ?",
        role,
        after,
        limit,
        skip,
      )
      .toArray();
  return sql
    .exec<MemberRow>(
      "SELECT account_id AS accountId, role FROM members WHERE account_id > ? " +
        "ORDER BY account_id LIMIT ? OFFSET ?",
      after,
      limit,
      skip,
    )
    .toArray();
}

/**
 * Members by login, case-insensitive, after `after` (the lowered login and account id of the last
 * one read, null from the start): logins' own index, joined to members for the role.
 */
function listMembersByLogin(
  sql: SqlStorage,
  after: { readonly login: string; readonly accountId: number } | null,
  limit: number,
  role: Reach.MemberRole | null,
): (MemberRow & { readonly loginLc: string })[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (after !== null) {
    where.push("(ifnull(l.login_lc, ''), l.account_id) > (?, ?)");
    args.push(after.login, after.accountId);
  }
  if (role !== null) {
    where.push("m.role = ?");
    args.push(role);
  }
  return sql
    .exec<MemberRow & { readonly loginLc: string }>(
      "SELECT m.account_id AS accountId, m.role, ifnull(l.login_lc, '') AS loginLc " +
        "FROM logins AS l JOIN members AS m ON m.account_id = l.account_id" +
        (where.length === 0 ? "" : " WHERE " + where.join(" AND ")) +
        " ORDER BY ifnull(l.login_lc, ''), l.account_id LIMIT ?",
      ...args,
      limit,
    )
    .toArray();
}

/**
 * The Tenant's own accounts (its person, or its agents) keep their logins from the directory
 * aspect's copy (reach 0009's triggers): the fill never reads them, and the directory, which
 * leaves owned agents out of a lookup by id, never blanks them.
 */
const OWN_LOGINS_APART =
  "AND NOT EXISTS (SELECT 1 FROM accounts o WHERE o.account_id = logins.account_id AND o.kind <> 'Organization')";

/** The people (members and direct grantees) whose login is oldest (unfilled first), at most `limit`, refreshed before `before`. */
function staleMemberLogins(
  sql: SqlStorage,
  before: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly accountId: number }>(
      "SELECT account_id AS accountId FROM logins WHERE refreshed_at < ? " +
        OWN_LOGINS_APART +
        " ORDER BY refreshed_at, account_id LIMIT ?",
      before,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/** Whether the directory was asked for this login before. */
function loginAsked(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM logins WHERE account_id = ? AND refreshed_at > 0",
        accountId,
      )
      .toArray().length > 0
  );
}

/** A person's login as the directory has it now (null: the directory doesn't know it). */
function setMemberLogin(
  sql: SqlStorage,
  accountId: number,
  login: string | null,
  now: number,
): void {
  sql
    .exec(
      "UPDATE logins SET login_lc = ?, refreshed_at = ? WHERE account_id = ? RETURNING account_id",
      login === null ? null : login.toLowerCase(),
      now,
      accountId,
    )
    .toArray();
}

/** The oldest refresh among the logins kept (null: none). */
function oldestMemberLogin(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ readonly at: number }>(
        "SELECT refreshed_at AS at FROM logins WHERE true " +
          OWN_LOGINS_APART +
          " ORDER BY refreshed_at LIMIT 1",
      )
      .toArray()[0]?.at ?? null
  );
}

function selectLoginsDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ readonly dueAt: number | null }>(
      "SELECT due_at AS dueAt FROM member_logins_state WHERE id = 1",
    )
    .one().dueAt;
}

function setLoginsDue(sql: SqlStorage, at: number | null): void {
  sql
    .exec(
      "UPDATE member_logins_state SET due_at = ? WHERE id = 1 RETURNING id",
      at,
    )
    .toArray();
}

/** The org's totals, kept by triggers (reach 0004): one read, never a count over the rows. */
type CountsRow = {
  readonly owner: number;
  readonly member: number;
  readonly teams: number;
};

function selectCounts(sql: SqlStorage): CountsRow {
  return sql
    .exec<CountsRow>(
      "SELECT COALESCE(MAX(CASE name WHEN 'owner' THEN n END), 0) AS owner, " +
        "COALESCE(MAX(CASE name WHEN 'member' THEN n END), 0) AS member, " +
        "COALESCE(MAX(CASE name WHEN 'teams' THEN n END), 0) AS teams FROM reach_counts",
    )
    .one();
}

/** The org's base role (null: none, and always for a person's Tenant). */
function selectBase(sql: SqlStorage): Reach.Role | null {
  return (
    sql
      .exec<{ readonly role: Reach.Role | null }>(
        "SELECT role FROM base WHERE id = 1",
      )
      .toArray()[0]?.role ?? null
  );
}

/** Of `ids` (≤ 100; the caller bounds them), the members and their roles. */
function whichMembers(sql: SqlStorage, ids: readonly number[]): MemberRow[] {
  if (ids.length === 0) return [];
  return sql
    .exec<MemberRow>(
      "SELECT account_id AS accountId, role FROM members WHERE account_id IN (" +
        ids.map(() => "?").join(", ") +
        ") ORDER BY account_id",
      ...ids,
    )
    .toArray();
}

function putBase(sql: SqlStorage, role: Reach.Role | null): Reach.Role | null {
  return sql
    .exec<{ readonly role: Reach.Role | null }>(
      "INSERT INTO base (id, role) VALUES (1, ?) " +
        "ON CONFLICT (id) DO UPDATE SET role = excluded.role RETURNING role",
      role,
    )
    .one().role;
}

// ---- teams ----

type TeamRow = {
  readonly teamId: number;
  readonly slug: string;
  readonly name: string;
  /** Its members, kept by triggers on team_members (reach 0003). */
  readonly members: number;
};

const TEAM_COLUMNS = "team_id AS teamId, slug, name, members";

/** Ids each organization has for its teams. */
const TEAM_IDS = 1_000_000;

/**
 * A new team of organization `orgId`'s. Its id is the organization's own range and the next number
 * team_ids hands out, so it's never used twice, here or by any other organization. Repositories keep
 * these ids (who may skip a rule, whom an approval counts for), and a repository can move to another
 * owner: a number every organization counted from 1 would then name a team nobody chose. It's the
 * id the API shows.
 */
function insertTeam(
  sql: SqlStorage,
  orgId: number,
  slug: string,
  name: string,
): TeamRow {
  const { last } = sql
    .exec<{ readonly last: number }>(
      "UPDATE team_ids SET last = last + 1 WHERE k = 0 RETURNING last",
    )
    .one();
  return sql
    .exec<TeamRow>(
      "INSERT INTO teams (team_id, slug, name) VALUES (?, ?, ?) RETURNING " +
        TEAM_COLUMNS,
      orgId * TEAM_IDS + last,
      slug,
      name,
    )
    .one();
}

/** A team's slug and name changed; undefined when there's no such team. */
function putTeam(
  sql: SqlStorage,
  teamId: number,
  slug: string,
  name: string,
): TeamRow | undefined {
  return sql
    .exec<TeamRow>(
      "UPDATE teams SET slug = ?, name = ? WHERE team_id = ? RETURNING " +
        TEAM_COLUMNS,
      slug,
      name,
      teamId,
    )
    .toArray()[0];
}

function selectTeam(sql: SqlStorage, teamId: number): TeamRow | undefined {
  return sql
    .exec<TeamRow>(
      "SELECT " + TEAM_COLUMNS + " FROM teams WHERE team_id = ?",
      teamId,
    )
    .toArray()[0];
}

function selectTeamBySlug(sql: SqlStorage, slug: string): TeamRow | undefined {
  return sql
    .exec<TeamRow>(
      "SELECT " + TEAM_COLUMNS + " FROM teams WHERE slug = ?",
      slug,
    )
    .toArray()[0];
}

/** Of `slugs` (≤ 100; the caller bounds them), the teams this org has, by slug. */
type TeamNamed = {
  readonly slug: string;
  readonly teamId: number;
  readonly name: string;
};

function teamsBySlugs(sql: SqlStorage, slugs: readonly string[]): TeamNamed[] {
  if (slugs.length === 0) return [];
  return sql
    .exec<TeamNamed>(
      "SELECT slug, team_id AS teamId, name FROM teams WHERE slug IN (" +
        slugs.map(() => "?").join(", ") +
        ") ORDER BY slug",
      ...slugs,
    )
    .toArray();
}

/** The teams among `ids` this org has, by the primary key. */
function teamsByIds(sql: SqlStorage, ids: readonly number[]): TeamNamed[] {
  if (ids.length === 0) return [];
  return sql
    .exec<TeamNamed>(
      "SELECT slug, team_id AS teamId, name FROM teams WHERE team_id IN (" +
        ids.map(() => "?").join(", ") +
        ") ORDER BY slug",
      ...ids,
    )
    .toArray();
}

/** Remove a team, and with it its memberships and its grants. */
function removeTeam(sql: SqlStorage, teamId: number): TeamRow | undefined {
  sql
    .exec(
      "DELETE FROM team_members WHERE team_id = ? RETURNING account_id",
      teamId,
    )
    .toArray();
  sql
    .exec("DELETE FROM team_grants WHERE team_id = ? RETURNING repo_id", teamId)
    .toArray();
  return sql
    .exec<TeamRow>(
      "DELETE FROM teams WHERE team_id = ? RETURNING " + TEAM_COLUMNS,
      teamId,
    )
    .toArray()[0];
}

function listTeams(
  sql: SqlStorage,
  after: number,
  limit: number,
  skip = 0,
): TeamRow[] {
  return sql
    .exec<TeamRow>(
      "SELECT " +
        TEAM_COLUMNS +
        " FROM teams WHERE team_id > ? ORDER BY team_id LIMIT ? OFFSET ?",
      after,
      limit,
      skip,
    )
    .toArray();
}

/**
 * Add an account to a team, only while it's a member, as `role`; on one there already, `role` sets
 * its role, and none leaves it as it was (the no-op update makes RETURNING answer for it). The
 * role it has now; undefined only when refused.
 */
function putTeamMember(
  sql: SqlStorage,
  teamId: number,
  accountId: number,
  role: Reach.TeamRole | null,
): Reach.TeamRole | undefined {
  return sql
    .exec<{ readonly role: Reach.TeamRole }>(
      "INSERT INTO team_members (team_id, account_id, role) " +
        "SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM members WHERE account_id = ?) " +
        "ON CONFLICT (team_id, account_id) DO UPDATE SET role = COALESCE(?, role) " +
        "RETURNING role",
      teamId,
      accountId,
      role ?? "member",
      accountId,
      role,
    )
    .toArray()[0]?.role;
}

function removeTeamMember(
  sql: SqlStorage,
  teamId: number,
  accountId: number,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM team_members WHERE team_id = ? AND account_id = ? RETURNING team_id",
        teamId,
        accountId,
      )
      .toArray().length > 0
  );
}

/** A team's members from `after`, by id, with their roles; `role` keeps those with it alone. */
function listTeamMembers(
  sql: SqlStorage,
  teamId: number,
  after: number,
  limit: number,
  skip = 0,
  role: Reach.TeamRole | null = null,
): Reach.TeamMember[] {
  return sql
    .exec<Reach.TeamMember>(
      "SELECT account_id AS accountId, role FROM team_members " +
        "WHERE team_id = ? AND account_id > ? AND (? IS NULL OR role = ?) " +
        "ORDER BY account_id LIMIT ? OFFSET ?",
      teamId,
      after,
      role,
      role,
      limit,
      skip,
    )
    .toArray();
}

/** `accountId`'s role on team `teamId`; undefined when it isn't on it. */
function selectTeamMemberRole(
  sql: SqlStorage,
  teamId: number,
  accountId: number,
): Reach.TeamRole | undefined {
  return sql
    .exec<{ readonly role: Reach.TeamRole }>(
      "SELECT role FROM team_members WHERE team_id = ? AND account_id = ?",
      teamId,
      accountId,
    )
    .toArray()[0]?.role;
}

/**
 * Whether `slug` is or was another team's than `teamId`, as the audit log's names keep every slug
 * each team has had (reach 0016): a CODEOWNERS line, or anything else written by slug, may still
 * name it.
 */
function slugWasAnotherTeams(
  sql: SqlStorage,
  slug: string,
  teamId: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM audit_names WHERE kind = 'team' AND name = ? AND id <> ? LIMIT 1",
        slug,
        // Its ids are text, as audit-sql's names hold them.
        String(teamId),
      )
      .toArray().length > 0
  );
}

function putTeamGrant(
  sql: SqlStorage,
  repoId: number,
  teamId: number,
  role: Reach.Role,
): void {
  sql
    .exec(
      "INSERT INTO team_grants (repo_id, team_id, role) VALUES (?, ?, ?) " +
        "ON CONFLICT (repo_id, team_id) DO UPDATE SET role = excluded.role RETURNING role",
      repoId,
      teamId,
      role,
    )
    .one();
}

/** A team's role on a repository; undefined when it has no grant there. */
function selectTeamGrant(
  sql: SqlStorage,
  repoId: number,
  teamId: number,
): Reach.Role | undefined {
  return sql
    .exec<{ role: Reach.Role }>(
      "SELECT role FROM team_grants WHERE repo_id = ? AND team_id = ?",
      repoId,
      teamId,
    )
    .toArray()[0]?.role;
}

function removeTeamGrant(
  sql: SqlStorage,
  repoId: number,
  teamId: number,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM team_grants WHERE repo_id = ? AND team_id = ? RETURNING role",
        repoId,
        teamId,
      )
      .toArray().length > 0
  );
}

/** The teams granted a repository (a repository has few; bounded by the org's teams). */
function repoTeams(
  sql: SqlStorage,
  repoId: number,
  after: number,
  limit: number,
  skip = 0,
): (TeamRow & { readonly role: Reach.Role })[] {
  return sql
    .exec<TeamRow & { readonly role: Reach.Role }>(
      "SELECT t.team_id AS teamId, t.slug AS slug, t.name AS name, t.members AS members, " +
        "g.role AS role " +
        "FROM team_grants g JOIN teams t ON t.team_id = g.team_id " +
        "WHERE g.repo_id = ? AND g.team_id > ? ORDER BY g.team_id LIMIT ? OFFSET ?",
      repoId,
      after,
      limit,
      skip,
    )
    .toArray();
}

/**
 * A team's repositories, by id, with the facts the directory aspect keeps for each (team_grants by
 * its team index, each repository by its key): a grant whose repository isn't listed here is left
 * out, as it reaches nothing.
 */
function teamRepos(
  sql: SqlStorage,
  teamId: number,
  after: number,
  limit: number,
  skip = 0,
): Reach.TeamRepo[] {
  return sql
    .exec<Reach.TeamRepo>(
      "SELECT r.repo_id AS repoId, r.name AS name, r.visibility AS visibility, " +
        "r.description AS description, r.default_branch AS defaultBranch, " +
        "r.created_at AS createdAt, r.updated_at AS updatedAt, r.pushed_at AS pushedAt, " +
        "g.role AS role FROM team_grants g JOIN repos r ON r.repo_id = g.repo_id " +
        "WHERE g.team_id = ? AND g.repo_id > ? ORDER BY g.repo_id LIMIT ? OFFSET ?",
      teamId,
      after,
      limit,
      skip,
    )
    .toArray();
}

/** The account's teams in this org (for protection's team bypass); empty for a non-member. */
function teamsOf(sql: SqlStorage, accountId: number): number[] {
  return sql
    .exec<{ readonly teamId: number }>(
      "SELECT team_id AS teamId FROM team_members WHERE account_id = ? ORDER BY team_id LIMIT 100",
      accountId,
    )
    .toArray()
    .map((r) => r.teamId);
}

/**
 * Whether the owner term of the rule can rank any repository here for the account: it owns one, or
 * owns an agent that does. An owner's agent gets nothing from ownership (A-339). Bounded by the
 * account's own agents.
 */
function ownsHere(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec<{ readonly owns: number }>(
        "SELECT (EXISTS (SELECT 1 FROM repos WHERE owner_id = ?)" +
          " OR EXISTS (SELECT 1 FROM accounts bo" +
          " JOIN accounts bu ON bu.account_id = bo.owner_id AND bu.kind = 'User'" +
          " JOIN repos r ON r.owner_id = bo.account_id" +
          " WHERE bo.owner_id = ? AND bo.kind = 'Bot')) AS owns",
        accountId,
        accountId,
      )
      .one().owns === 1
  );
}

// ---- direct grants ----

type AccessRow = {
  readonly repoId: number;
  readonly accountId: number;
  readonly role: Reach.Role;
  readonly refs: string | null;
  readonly paths: string | null;
};

const ACCESS_COLUMNS =
  "repo_id AS repoId, account_id AS accountId, role, refs, paths";

/** `giverRoot`: where an agent gave it, the first agent of its tree (the one a person made); else null. */
function putAccess(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  grant: Reach.GrantPut,
  giverRoot: number | null = null,
): AccessRow {
  sql
    .exec(
      "DELETE FROM shut_out WHERE repo_id = ? AND account_id = ? RETURNING repo_id",
      repoId,
      accountId,
    )
    .toArray();
  return sql
    .exec<AccessRow>(
      "INSERT INTO access (repo_id, account_id, role, refs, paths, giver_root) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (repo_id, account_id) DO UPDATE SET role = excluded.role, " +
        "refs = excluded.refs, paths = excluded.paths, giver_root = excluded.giver_root RETURNING " +
        ACCESS_COLUMNS,
      repoId,
      accountId,
      grant.role,
      grant.refs === null ? null : JSON.stringify(grant.refs),
      grant.paths === null ? null : JSON.stringify(grant.paths),
      giverRoot,
    )
    .one();
}

/**
 * Whether link `i` of `accounts` (a principal, then its chain) counts as itself on `repoId` in a
 * required review: a person, an agent a person made, one that owns the repository, or one given a role
 * there by someone outside its own tree of agents, directly or as a member or through a team. A role
 * from that tree isn't one, and neither is an organization's agent's grant, which its maker sets.
 */
function countsItself(
  sql: SqlStorage,
  repoId: number,
  accounts: readonly number[],
  i: number,
): boolean {
  const id = accounts[i] ?? 0;
  if (!inherits(accounts, i)) return true;
  const standing = reachRank({ public: false, direct: false });
  return (
    sql
      .exec<{ readonly own: number }>(
        "SELECT (" +
          standing.sql +
          " > 0 OR EXISTS (SELECT 1 FROM access a WHERE a.repo_id = r.repo_id AND a.account_id = ?" +
          " AND (a.giver_root IS NULL OR a.giver_root NOT IN (SELECT value FROM json_each(?)))))" +
          " AS own FROM repos r WHERE r.repo_id = ?",
        ...standing.args(id),
        id,
        JSON.stringify(accounts),
        repoId,
      )
      .toArray()[0]?.own === 1
  );
}

function removeAccess(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): AccessRow | undefined {
  return sql
    .exec<AccessRow>(
      "DELETE FROM access WHERE repo_id = ? AND account_id = ? RETURNING " +
        ACCESS_COLUMNS,
      repoId,
      accountId,
    )
    .toArray()[0];
}

/** Where a window of `size` repositories by id after `after` ends: its last id, or null when fewer remain. */
function repoWindowEnd(
  sql: SqlStorage,
  after: number,
  size: number,
): number | null {
  return (
    sql
      .exec<{ readonly repoId: number }>(
        "SELECT repo_id AS repoId FROM repos WHERE repo_id > ? ORDER BY repo_id LIMIT 1 OFFSET ?",
        after,
        size - 1,
      )
      .toArray()[0]?.repoId ?? null
  );
}

/**
 * The repositories in (after, through] an account holds a role on by its own standing (a public one
 * isn't its), by id, at most `limit`, each with the role it acts with: the lowest over it and each
 * link of its chain, as GET /reach/role ranks them. `seen` (a viewer's lowestRank; null: no
 * filter) keeps only the repositories it ranks above 0, and `only` (null: no filter) those it names,
 * in the same read. An agent another agent made has the standing of the agent above it that a
 * person made, except where it or one between them is shut out.
 */
function rankedRepos(
  sql: SqlStorage,
  accountId: number,
  chain: readonly number[],
  seen: RankSql | null,
  only: readonly number[] | null,
  after: number,
  through: number | null,
  limit: number,
): { readonly repoId: number; readonly rank: number }[] {
  const person = chain.findIndex((id) => !isAgentId(id));
  const links = [accountId, ...(person < 0 ? chain : chain.slice(0, person))];
  const anchor = isAgentId(accountId) ? (links.at(-1) ?? accountId) : accountId;
  const own = lowestRank([anchor], { public: false, direct: true });
  const below = links.filter((id) => id !== anchor);
  const acts = lowestRank([accountId, ...chain], {
    public: true,
    direct: true,
  });
  return sql
    .exec<{ readonly repoId: number; readonly rank: number }>(
      "SELECT repoId, rank FROM (SELECT r.repo_id AS repoId, " +
        acts.sql +
        " AS rank, " +
        own.sql +
        " AS own FROM repos r WHERE r.repo_id > ?" +
        (through === null ? "" : " AND r.repo_id <= ?") +
        (seen === null ? "" : " AND " + seen.sql + " > 0") +
        (only === null
          ? ""
          : " AND r.repo_id IN (SELECT value FROM json_each(?))") +
        (below.length === 0
          ? ""
          : " AND NOT EXISTS (SELECT 1 FROM shut_out so WHERE so.repo_id = r.repo_id" +
            " AND so.account_id IN (SELECT value FROM json_each(?)))") +
        ") WHERE own > 0 ORDER BY repoId LIMIT ?",
      ...acts.args,
      ...own.args,
      after,
      ...(through === null ? [] : [through]),
      ...(seen === null ? [] : seen.args),
      ...(only === null ? [] : [JSON.stringify(only)]),
      ...(below.length === 0 ? [] : [JSON.stringify(below)]),
      limit,
    )
    .toArray();
}

/** The home of an agent this Tenant holds no account row for, as recorded when it was granted. */
function selectAgentHome(sql: SqlStorage, accountId: number): number | null {
  return (
    sql
      .exec<{ readonly homeId: number }>(
        "SELECT home_id AS homeId FROM agent_homes WHERE account_id = ?",
        accountId,
      )
      .toArray()[0]?.homeId ?? null
  );
}

function putAgentHome(
  sql: SqlStorage,
  accountId: number,
  homeId: number,
): void {
  sql
    .exec(
      "INSERT INTO agent_homes (account_id, home_id) VALUES (?, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET home_id = excluded.home_id RETURNING account_id",
      accountId,
      homeId,
    )
    .toArray();
}

/** A repository's direct grantees and their roles, for telling their homes it's gone. */
function repoGrants(
  sql: SqlStorage,
  repoId: number,
): { readonly accountId: number; readonly role: Reach.Role }[] {
  return sql
    .exec<{ readonly accountId: number; readonly role: Reach.Role }>(
      "SELECT account_id AS accountId, role FROM access WHERE repo_id = ?",
      repoId,
    )
    .toArray();
}

/** Whether the account holds any direct grant here. */
function hasAccess(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec<{ readonly any: number }>(
        "SELECT EXISTS (SELECT 1 FROM access WHERE account_id = ?) AS any",
        accountId,
      )
      .one().any === 1
  );
}

function selectAccess(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): AccessRow | undefined {
  return sql
    .exec<AccessRow>(
      "SELECT " +
        ACCESS_COLUMNS +
        " FROM access WHERE repo_id = ? AND account_id = ?",
      repoId,
      accountId,
    )
    .toArray()[0];
}

/** A repository's direct grants after `after` by account id, at most `limit`. */
function listAccess(
  sql: SqlStorage,
  repoId: number,
  after: number,
  limit: number,
): (AccessRow & { readonly giverRoot: number | null })[] {
  return sql
    .exec<AccessRow & { readonly giverRoot: number | null }>(
      "SELECT " +
        ACCESS_COLUMNS +
        ", giver_root AS giverRoot FROM access WHERE repo_id = ? AND account_id > ? ORDER BY account_id LIMIT ?",
      repoId,
      after,
      limit,
    )
    .toArray();
}

/**
 * The limits someone's access to a repository stands at: a live invitation's, which a new one
 * or a grant replaces; else their direct grant's; else none.
 */
function limitsInForce(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  now: number,
): Pick<Reach.GrantPut, "refs" | "paths"> {
  const pending = sql
    .exec<Pick<AccessRow, "refs" | "paths">>(
      "SELECT refs, paths FROM invitations WHERE invitee_id = ? AND kind = 'repo' " +
        "AND repo_id = ? AND expires_at > ?",
      accountId,
      repoId,
      now,
    )
    .toArray()[0];
  const row = pending ?? selectAccess(sql, repoId, accountId);
  return {
    refs: patterns(row?.refs ?? null),
    paths: patterns(row?.paths ?? null),
  };
}

/** A stored JSON list of patterns, or null for every one. */
function patterns(stored: string | null): readonly string[] | null {
  if (stored === null) return null;
  const parsed: unknown = JSON.parse(stored);
  return Array.isArray(parsed)
    ? parsed.filter((p): p is string => typeof p === "string")
    : null;
}

/**
 * The accounts with a fact on a repository, after `after`, by id: the owner and the owner's
 * person (for an agent's repository), the org's members, and direct grantees. Ranked by the caller.
 */
function candidates(
  sql: SqlStorage,
  repoId: number,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly accountId: number }>(
      "SELECT DISTINCT id AS accountId FROM (" +
        "SELECT r.owner_id AS id FROM repos r WHERE r.repo_id = ? " +
        "UNION SELECT bo.owner_id FROM repos r JOIN accounts bo ON bo.account_id = r.owner_id " +
        "AND bo.kind = 'Bot' WHERE r.repo_id = ? AND bo.owner_id IS NOT NULL " +
        "UNION SELECT m.account_id FROM members m JOIN repos r ON r.repo_id = ? " +
        "JOIN accounts o ON o.account_id = r.owner_id AND o.kind = 'Organization' " +
        "UNION SELECT a.account_id FROM access a WHERE a.repo_id = ?" +
        ") WHERE id > ? ORDER BY id LIMIT ?",
      repoId,
      repoId,
      repoId,
      repoId,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/**
 * The people who administer a repository outright, by id, at most `limit`: its owner, the person of an
 * agent that owns it, the owning org's owners, and whoever holds admin here directly (not limited to
 * some branches or paths) or through a team. Never `except`. Each source reads `limit` rows at most.
 * An agent's id is past every person's (isAgentId), so `below` leaves agents out.
 */
function administrators(
  sql: SqlStorage,
  repoId: number,
  except: number | null,
  below: number,
  limit: number,
): number[] {
  const from = (source: string, id: string): string =>
    "SELECT id FROM (SELECT " +
    id +
    " AS id " +
    source +
    " AND " +
    id +
    " < ?2 AND " +
    id +
    " <> ?3 ORDER BY id LIMIT ?4)";
  return sql
    .exec<{ readonly id: number }>(
      [
        from(
          "FROM repos r JOIN accounts o ON o.account_id = r.owner_id AND o.kind = 'User' WHERE r.repo_id = ?1",
          "r.owner_id",
        ),
        from(
          "FROM repos r JOIN accounts o ON o.account_id = r.owner_id AND o.kind = 'Bot' WHERE r.repo_id = ?1",
          "o.owner_id",
        ),
        from(
          "FROM members m WHERE m.role = 'owner' AND EXISTS (SELECT 1 FROM repos r JOIN accounts o " +
            "ON o.account_id = r.owner_id AND o.kind = 'Organization' WHERE r.repo_id = ?1)",
          "m.account_id",
        ),
        from(
          "FROM access a WHERE a.repo_id = ?1 AND a.role = 'admin' AND a.refs IS NULL AND a.paths IS NULL",
          "a.account_id",
        ),
        from(
          "FROM team_grants g JOIN team_members tm ON tm.team_id = g.team_id WHERE g.repo_id = ?1 AND g.role = 'admin'",
          "tm.account_id",
        ),
      ].join(" UNION ") + " ORDER BY id LIMIT ?4",
      repoId,
      below,
      except ?? 0,
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/** A place in the people order: a login lowered ('' before it's filled), then the account id. */
type LoginKey = { readonly login: string; readonly accountId: number };

const LOGIN_KEY = "(ifnull(l.login_lc, ''), l.account_id)";
/** The same order, for ORDER BY (which takes the terms, not a row value). */
const LOGIN_ORDER = "ifnull(l.login_lc, ''), l.account_id";

/**
 * Where a window of `size` logins after `after` ends: the key of its last row, or null when fewer
 * than `size` remain. A people page reads within one window, so it looks at `size` rows at most.
 */
function loginsWindowEnd(
  sql: SqlStorage,
  after: LoginKey | null,
  size: number,
): LoginKey | null {
  return (
    sql
      .exec<LoginKey>(
        "SELECT ifnull(l.login_lc, '') AS login, l.account_id AS accountId FROM logins l" +
          (after === null ? "" : " WHERE " + LOGIN_KEY + " > (?, ?)") +
          " ORDER BY " +
          LOGIN_ORDER +
          " LIMIT 1 OFFSET ?",
        ...(after === null ? [] : [after.login, after.accountId]),
        size - 1,
      )
      .toArray()[0] ?? null
  );
}

/**
 * What can give an agent a role on the repository, as a predicate over a `logins` row `l`: an agent
 * another agent made, through the agent above it whose grants reach it (made_agents, directly or by
 * a team), and an organization's agent whose grant names the repository (GRANT_RANK). A superset,
 * which the caller ranks. access-1 replaces this one function: its own row, or "all of <owner>'s
 * repositories", never a team.
 */
function agentCandidates(repoId: number): {
  readonly direct: readonly string[];
  readonly all: readonly string[];
  readonly args: { readonly direct: number[]; readonly all: number[] };
} {
  return {
    direct: [
      "EXISTS (SELECT 1 FROM made_agents d JOIN access a ON a.account_id = d.anchor_id " +
        "AND a.repo_id = ? WHERE d.account_id = l.account_id)",
    ],
    all: [
      "EXISTS (SELECT 1 FROM repos r WHERE r.repo_id = ? AND " +
        GRANTED_HERE.replace("?", "l.account_id") +
        " AND " +
        GRANT_RANK.replace("?", "l.account_id") +
        " > 0)",
      "EXISTS (SELECT 1 FROM made_agents d JOIN team_members tm ON tm.account_id = d.anchor_id " +
        "JOIN team_grants g ON g.team_id = tm.team_id AND g.repo_id = ? " +
        "WHERE d.account_id = l.account_id)",
    ],
    args: { direct: [repoId], all: [repoId, repoId] },
  };
}

/**
 * Whether a `logins` row `l` holds a role on the repository that `scope` lists: a direct grant
 * (`outside`: to a non-member), and for `all` also a member the org's rule reaches it with
 * (`members`: every member under a base role, only owners without one, none for a repository no org
 * owns), a member of a team granted it, and what agentCandidates names.
 */
function peopleWhere(
  repoId: number,
  scope: "all" | "direct" | "outside",
  members: "all" | "owners" | "none",
): { readonly where: string[]; readonly args: (string | number)[] } {
  const direct =
    "EXISTS (SELECT 1 FROM access a WHERE a.repo_id = ? AND a.account_id = l.account_id)";
  const agents = agentCandidates(repoId);
  const terms: string[] = [
    scope === "outside"
      ? direct +
        " AND NOT EXISTS (SELECT 1 FROM members m WHERE m.account_id = l.account_id)"
      : direct,
    ...agents.direct,
  ];
  const args: (string | number)[] = [repoId, ...agents.args.direct];
  if (scope === "all") {
    // The organization's own agents, as its members are: never outside, nor on a trimmed page.
    terms.push(...agents.all);
    args.push(...agents.args.all);
    if (members !== "none")
      terms.push(
        "EXISTS (SELECT 1 FROM members m WHERE m.account_id = l.account_id" +
          (members === "owners" ? " AND m.role = 'owner'" : "") +
          ")",
      );
    terms.push(
      "EXISTS (SELECT 1 FROM team_members tm JOIN team_grants g ON g.team_id = tm.team_id " +
        "AND g.repo_id = ? WHERE tm.account_id = l.account_id)",
    );
    args.push(repoId);
  }
  const where = ["(" + terms.join(" OR ") + ")"];
  // An organization's own agent here holds its grant's role, whatever else names it (peopleOf ranks it
  // so, a direct grant or a maker's role notwithstanding). Off the "all" scope it isn't direct, and as
  // a candidate it ranked to nothing: a page of them read "1+" over an empty list on Settings › Access.
  if (scope !== "all") {
    where.push(
      "NOT EXISTS (SELECT 1 FROM repos r WHERE r.repo_id = ? AND " +
        GRANTED_HERE.replace("?", "l.account_id") +
        ")",
    );
    args.push(repoId);
  }
  return { where, args };
}

/** Who of the logins in (after, through] holds a role on the repository (peopleWhere), by login. */
function peopleByLogin(
  sql: SqlStorage,
  repoId: number,
  scope: "all" | "direct" | "outside",
  members: "all" | "owners" | "none",
  after: LoginKey | null,
  through: LoginKey | null,
  limit: number,
): LoginKey[] {
  const { where, args } = peopleWhere(repoId, scope, members);
  if (after !== null) {
    where.push(LOGIN_KEY + " > (?, ?)");
    args.push(after.login, after.accountId);
  }
  if (through !== null) {
    where.push(LOGIN_KEY + " <= (?, ?)");
    args.push(through.login, through.accountId);
  }
  return sql
    .exec<LoginKey>(
      "SELECT ifnull(l.login_lc, '') AS login, l.account_id AS accountId FROM logins l WHERE " +
        where.join(" AND ") +
        " ORDER BY " +
        LOGIN_ORDER +
        " LIMIT ?",
      ...args,
      limit,
    )
    .toArray();
}

/** A place in the Members order: people (0) before agents (1), then by login. */
type GroupKey = LoginKey & { readonly agent: 0 | 1 };

// Agents' ids are AGENT_IDS and up (the older ones from LEGACY_AGENT_IDS, above it), and an
// organization's or a person's below it, so one comparison sorts people before agents.
const GROUP_KEY =
  "(l.account_id >= " +
  String(AGENT_IDS) +
  ", ifnull(l.login_lc, ''), l.account_id)";
const GROUP_ORDER =
  "l.account_id >= " +
  String(AGENT_IDS) +
  ", ifnull(l.login_lc, ''), l.account_id";

/**
 * Who holds a role on the repository (peopleWhere), people before agents, each by login, after
 * `after`, at most `limit`: the order Members groups its roles in, so a repository's people come
 * first however many agents it has.
 */
function peopleInOrder(
  sql: SqlStorage,
  repoId: number,
  scope: "all" | "direct" | "outside",
  members: "all" | "owners" | "none",
  after: GroupKey | null,
  limit: number,
): GroupKey[] {
  const { where, args } = peopleWhere(repoId, scope, members);
  if (after !== null) {
    where.push(GROUP_KEY + " > (?, ?, ?)");
    args.push(after.agent, after.login, after.accountId);
  }
  return sql
    .exec<{
      readonly agent: number;
      readonly login: string;
      readonly accountId: number;
    }>(
      "SELECT l.account_id >= " +
        String(AGENT_IDS) +
        " AS agent, ifnull(l.login_lc, '') AS login, l.account_id AS accountId FROM logins l WHERE " +
        where.join(" AND ") +
        " ORDER BY " +
        GROUP_ORDER +
        " LIMIT ?",
      ...args,
      limit,
    )
    .toArray()
    .map((r) => ({
      agent: r.agent === 0 ? 0 : 1,
      login: r.login,
      accountId: r.accountId,
    }));
}

/**
 * An organization's agent's rank on one of the organization's repositories, by its grant
 * (GRANT_RANK); undefined for any other account or repository, whose rank its roles give.
 */
function grantRankOn(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): number | undefined {
  return sql
    .exec<{ readonly rank: number }>(
      "SELECT " +
        GRANT_RANK +
        " AS rank FROM repos r WHERE r.repo_id = ? AND " +
        GRANTED_HERE,
      accountId,
      repoId,
      accountId,
    )
    .toArray()[0]?.rank;
}

/** The logins in (after, through], by login, at most `limit`: the candidates of a Users page. */
function loginsBetween(
  sql: SqlStorage,
  after: LoginKey | null,
  through: LoginKey | null,
  limit: number,
): LoginKey[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (after !== null) {
    where.push(LOGIN_KEY + " > (?, ?)");
    args.push(after.login, after.accountId);
  }
  if (through !== null) {
    where.push(LOGIN_KEY + " <= (?, ?)");
    args.push(through.login, through.accountId);
  }
  return sql
    .exec<LoginKey>(
      "SELECT ifnull(l.login_lc, '') AS login, l.account_id AS accountId FROM logins l" +
        (where.length === 0 ? "" : " WHERE " + where.join(" AND ")) +
        " ORDER BY " +
        LOGIN_ORDER +
        " LIMIT ?",
      ...args,
      limit,
    )
    .toArray();
}

/** A repository and the role one source gives an account on it, as a rank (rankOf). */
type RankedGrant = {
  readonly repoId: number;
  readonly rank: number;
};

/**
 * An account's direct grants ranked above `above`, highest first then by repository, at most
 * `limit`, and only on repositories `seen` ranks above 0 (null: every one). `seen` is the viewer's
 * rank over `r` (lowestRank), so what the viewer can't see is never read past.
 */
function directAbove(
  sql: SqlStorage,
  accountId: number,
  above: number,
  seen: RankSql | null,
  limit: number,
): RankedGrant[] {
  const rank = roleRank("a.role");
  return sql
    .exec<RankedGrant>(
      "SELECT a.repo_id AS repoId, " +
        rank +
        " AS rank FROM access a" +
        (seen === null ? "" : " JOIN repos r ON r.repo_id = a.repo_id") +
        " WHERE a.account_id = ? AND " +
        rank +
        " > ?" +
        (seen === null ? "" : " AND " + seen.sql + " > 0") +
        " ORDER BY rank DESC, a.repo_id LIMIT ?",
      accountId,
      above,
      ...(seen === null ? [] : seen.args),
      limit,
    )
    .toArray();
}

/** The same, through the account's teams: each repository once, at its highest team role. */
function teamAbove(
  sql: SqlStorage,
  accountId: number,
  above: number,
  seen: RankSql | null,
  limit: number,
): RankedGrant[] {
  const rank = "MAX(" + roleRank("g.role") + ")";
  return sql
    .exec<RankedGrant>(
      "SELECT g.repo_id AS repoId, " +
        rank +
        " AS rank FROM team_members tm JOIN team_grants g ON g.team_id = tm.team_id" +
        (seen === null ? "" : " JOIN repos r ON r.repo_id = g.repo_id") +
        " WHERE tm.account_id = ?" +
        (seen === null ? "" : " AND " + seen.sql + " > 0") +
        " GROUP BY g.repo_id HAVING " +
        rank +
        " > ? ORDER BY rank DESC, g.repo_id LIMIT ?",
      accountId,
      ...(seen === null ? [] : seen.args),
      above,
      limit,
    )
    .toArray();
}

/** Of `ids` (≤ 100; the caller bounds them), the Tenant's accounts and their kinds and owners. */
function accountsOf(
  sql: SqlStorage,
  ids: readonly number[],
): {
  readonly accountId: number;
  readonly kind: string;
  readonly ownerId: number | null;
}[] {
  if (ids.length === 0) return [];
  return sql
    .exec<{
      readonly accountId: number;
      readonly kind: string;
      readonly ownerId: number | null;
    }>(
      "SELECT account_id AS accountId, kind, owner_id AS ownerId FROM accounts WHERE account_id IN (" +
        ids.map(() => "?").join(", ") +
        ")",
      ...ids,
    )
    .toArray();
}

/** The teams granting the account a role on the repository, by slug, at most `limit`. */
function teamSources(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  limit: number,
): { readonly slug: string; readonly role: Reach.Role }[] {
  return sql
    .exec<{ readonly slug: string; readonly role: Reach.Role }>(
      "SELECT t.slug AS slug, g.role AS role FROM team_members tm " +
        "JOIN team_grants g ON g.team_id = tm.team_id AND g.repo_id = ? " +
        "JOIN teams t ON t.team_id = tm.team_id WHERE tm.account_id = ? ORDER BY t.slug LIMIT ?",
      repoId,
      accountId,
      limit,
    )
    .toArray();
}

/** The owning account of a repository here, and the person of an agent that owns it. */
function repoOwner(
  sql: SqlStorage,
  repoId: number,
):
  | {
      readonly ownerId: number;
      readonly kind: "User" | "Organization" | "Bot" | null;
      readonly login: string | null;
      readonly personId: number | null;
      readonly personLogin: string | null;
    }
  | undefined {
  return sql
    .exec<{
      readonly ownerId: number;
      readonly kind: "User" | "Organization" | "Bot" | null;
      readonly login: string | null;
      readonly personId: number | null;
      readonly personLogin: string | null;
    }>(
      "SELECT r.owner_id AS ownerId, o.kind AS kind, o.login AS login, " +
        "CASE WHEN o.kind = 'Bot' THEN o.owner_id END AS personId, p.login AS personLogin " +
        "FROM repos r LEFT JOIN accounts o ON o.account_id = r.owner_id " +
        "LEFT JOIN accounts p ON o.kind = 'Bot' AND p.account_id = o.owner_id WHERE r.repo_id = ?",
      repoId,
    )
    .toArray()[0];
}

// ---- invitations ----

type InvitationRow = {
  readonly inviteId: number;
  readonly kind: Reach.InvitationKind;
  readonly repoId: number | null;
  readonly inviteeId: number;
  readonly role: Reach.Role | Reach.MemberRole;
  readonly invitedBy: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** JSON lists of patterns; null for every one. */
  readonly refs: string | null;
  readonly paths: string | null;
};

const INVITATION_COLUMNS =
  "invite_id AS inviteId, kind, repo_id AS repoId, invitee_id AS inviteeId, role, " +
  "invited_by AS invitedBy, created_at AS createdAt, expires_at AS expiresAt, refs, paths";

/**
 * An invitation, replacing an earlier one for the same invitee and target; undefined, and nothing
 * written, when the Tenant already holds `max` live invitations besides the one it replaces.
 */
function putInvitation(
  sql: SqlStorage,
  i: Reach.InvitationCreate,
  invitedBy: number,
  now: number,
  expiresAt: number,
  max: number,
): InvitationRow | undefined {
  const live = sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM invitations WHERE expires_at > ? AND " +
        "NOT (invitee_id = ? AND kind = ? AND COALESCE(repo_id, 0) = ?)",
      now,
      i.inviteeId,
      i.kind,
      i.repoId ?? 0,
    )
    .one().n;
  if (live >= max) return undefined;
  sql
    .exec(
      "DELETE FROM invitations WHERE invitee_id = ? AND kind = ? AND COALESCE(repo_id, 0) = ? " +
        "RETURNING invite_id",
      i.inviteeId,
      i.kind,
      i.repoId ?? 0,
    )
    .toArray();
  return sql
    .exec<InvitationRow>(
      "INSERT INTO invitations (invite_id, kind, repo_id, invitee_id, role, invited_by, created_at, expires_at, refs, paths) " +
        "VALUES ((SELECT COALESCE(MAX(invite_id), 0) + 1 FROM invitations), ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
        INVITATION_COLUMNS,
      i.kind,
      i.repoId,
      i.inviteeId,
      i.role,
      invitedBy,
      now,
      expiresAt,
      i.refs === null ? null : JSON.stringify(i.refs),
      i.paths === null ? null : JSON.stringify(i.paths),
    )
    .toArray()[0];
}

/** A day, for invitationsMadeSince. */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How many invitations `scope` (a repository's id, or 0 for the org) made in the day before `now`,
 * counting no further than `cap`.
 */
function invitationsMadeToday(
  sql: SqlStorage,
  scope: number,
  now: number,
  cap: number,
): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM invitations_made WHERE scope = ? AND at > ? LIMIT ?)",
      scope,
      now - DAY_MS,
      cap,
    )
    .one().n;
}

/** Note an invitation `scope` made at `now`, and drop what's older than a day. */
function noteInvitationMade(sql: SqlStorage, scope: number, now: number): void {
  sql.exec(
    "DELETE FROM invitations_made WHERE scope = ? AND at <= ?",
    scope,
    now - DAY_MS,
  );
  sql.exec(
    "INSERT INTO invitations_made (scope, at) VALUES (?, ?)",
    scope,
    now,
  );
}

function selectInvitation(
  sql: SqlStorage,
  inviteId: number,
): InvitationRow | undefined {
  return sql
    .exec<InvitationRow>(
      "SELECT " + INVITATION_COLUMNS + " FROM invitations WHERE invite_id = ?",
      inviteId,
    )
    .toArray()[0];
}

/** A repository's invitations, invitee and id (a removal tells each home before they go). */
function selectRepoInvitations(
  sql: SqlStorage,
  repoId: number,
): { readonly inviteId: number; readonly inviteeId: number }[] {
  return sql
    .exec<{ readonly inviteId: number; readonly inviteeId: number }>(
      "SELECT invite_id AS inviteId, invitee_id AS inviteeId FROM invitations WHERE repo_id = ?",
      repoId,
    )
    .toArray();
}

function removeInvitation(
  sql: SqlStorage,
  inviteId: number,
): InvitationRow | undefined {
  return sql
    .exec<InvitationRow>(
      "DELETE FROM invitations WHERE invite_id = ? RETURNING " +
        INVITATION_COLUMNS,
      inviteId,
    )
    .toArray()[0];
}

/** Remove `inviteeId`'s invitation to the org, if any: its id. */
function removeOrgInvitationOf(
  sql: SqlStorage,
  inviteeId: number,
): number | undefined {
  return sql
    .exec<{ readonly inviteId: number }>(
      "DELETE FROM invitations WHERE invitee_id = ? AND kind = 'org' RETURNING invite_id AS inviteId",
      inviteeId,
    )
    .toArray()[0]?.inviteId;
}

/** Remove `inviteeId`'s invitation to a repository, if any, live or expired: its id. */
function removeRepoInvitationOf(
  sql: SqlStorage,
  repoId: number,
  inviteeId: number,
): number | undefined {
  return sql
    .exec<{ readonly inviteId: number }>(
      "DELETE FROM invitations WHERE invitee_id = ? AND kind = 'repo' AND repo_id = ? " +
        "RETURNING invite_id AS inviteId",
      inviteeId,
      repoId,
    )
    .toArray()[0]?.inviteId;
}

/** Open invitations, oldest first (≤ 100), optionally one repository's. */
/** Live invitations after `after` by id, at most `limit` (on `repoId` alone, when given). */
function listInvitations(
  sql: SqlStorage,
  repoId: number | null,
  kind: "org" | "repo" | null,
  now: number,
  after: number,
  limit: number,
): InvitationRow[] {
  return sql
    .exec<InvitationRow>(
      "SELECT " +
        INVITATION_COLUMNS +
        " FROM invitations WHERE expires_at > ? AND (? IS NULL OR repo_id = ?) " +
        "AND (? IS NULL OR kind = ?) AND invite_id > ? ORDER BY invite_id LIMIT ?",
      now,
      repoId,
      repoId,
      kind,
      kind,
      after,
      limit,
    )
    .toArray();
}

// ---- agent grants ----

/** An agent's grant row: its version, and its limits as JSON (null: unrestricted). */
interface GrantRow {
  readonly version: number;
  readonly limits: string | null;
  readonly stopped: Reach.AgentStop | null;
  /** Who stopped it last, kept once it begins again; null when it was revoked or retired. */
  readonly stoppedBy: string | null;
  /** When it last began again after being cut off, as heard here; null if it never was. */
  readonly resumedAt: number | null;
  /** When it was retired, as heard here, if it might act until then; null otherwise. */
  readonly retiredAt: number | null;
  /** When it last had no grant at all; null: never. */
  readonly endedAt: number | null;
}

type StoredGrantRow = {
  version: number;
  limits: string | null;
  stoppedAt: number | null;
  stoppedBy: string | null;
  resumedAt: number | null;
  retiredAt: number | null;
  endedAt: number | null;
};

const GRANT_COLUMNS =
  "version, limits, stopped_at AS stoppedAt, stopped_by AS stoppedBy, resumed_at AS resumedAt, " +
  "retired_at AS retiredAt, ended_at AS endedAt";

function grantRowOf(row: StoredGrantRow): GrantRow {
  const {
    version,
    limits,
    stoppedAt,
    stoppedBy,
    resumedAt,
    retiredAt,
    endedAt,
  } = row;
  return {
    version,
    limits,
    endedAt,
    stopped:
      stoppedAt === null || stoppedBy === null
        ? null
        : { at: stoppedAt, by: stoppedBy },
    stoppedBy,
    resumedAt,
    retiredAt,
  };
}

/**
 * Keep the newest grant delivered for an agent: a delivery at its row's version or newer replaces
 * it (a repeat is the same grant), an older one changes nothing. Returns the row as it stands.
 */
function putGrant(
  sql: SqlStorage,
  accountId: number,
  grant: Omit<GrantRow, "retiredAt"> & {
    /** The grant as auth sent it, when `limits` adds what the agent made; null: the same. */
    readonly given: string | null;
  },
): GrantRow {
  const { version, limits, given, stopped, stoppedBy, resumedAt, endedAt } =
    grant;
  sql
    .exec(
      "INSERT INTO agent_grants (account_id, version, limits, given, stopped_at, stopped_by, resumed_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET version = excluded.version, limits = excluded.limits, given = excluded.given, " +
        "stopped_at = excluded.stopped_at, stopped_by = excluded.stopped_by, resumed_at = excluded.resumed_at, " +
        "ended_at = COALESCE(excluded.ended_at, agent_grants.ended_at) " +
        "WHERE excluded.version >= agent_grants.version RETURNING account_id",
      accountId,
      version,
      limits,
      given,
      stopped?.at ?? null,
      stoppedBy,
      resumedAt,
      endedAt,
    )
    .toArray();
  return grantRowOf(
    sql
      .exec<StoredGrantRow>(
        "SELECT " + GRANT_COLUMNS + " FROM agent_grants WHERE account_id = ?",
        accountId,
      )
      .one(),
  );
}

/** The agent was retired at `at` while it might still act. The first time heard stands. */
function setRetired(sql: SqlStorage, accountId: number, at: number): void {
  sql
    .exec(
      "UPDATE agent_grants SET retired_at = ? WHERE account_id = ? AND retired_at IS NULL RETURNING account_id",
      at,
      accountId,
    )
    .toArray();
}

/** The agent was revoked: what it set going before it was retired is cut off too. */
function clearRetired(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "UPDATE agent_grants SET retired_at = NULL WHERE account_id = ? AND retired_at IS NOT NULL RETURNING account_id",
      accountId,
    )
    .toArray();
}

/** A repository where the agent was given a key. Again, it changes nothing. */
function insertAgentKeys(
  sql: SqlStorage,
  agentId: number,
  repoId: number,
): void {
  sql
    .exec(
      "INSERT INTO agent_keys (agent_id, repo_id) VALUES (?, ?) " +
        "ON CONFLICT DO NOTHING RETURNING repo_id",
      agentId,
      repoId,
    )
    .toArray();
}

/** The agent is gone for good, so it's never given a key again: nobody is above it on its account. */
/**
 * `repoId` was made by `agentIds` (the maker, when it's an agent homed here): recorded for each,
 * and added to the list of each whose grant makes repositories and names its repositories, its
 * grant as auth sent it kept beside (given). Two statements however long the chain.
 */
function insertMadeRepo(
  sql: SqlStorage,
  agentIds: readonly number[],
  repoId: number,
): void {
  const ids = JSON.stringify(agentIds);
  sql
    .exec(
      "INSERT OR IGNORE INTO agent_made_repos (agent_id, repo_id) SELECT value, ? FROM json_each(?) RETURNING agent_id",
      repoId,
      ids,
    )
    .toArray();
  sql
    .exec(
      "UPDATE agent_grants SET given = COALESCE(given, limits), limits = json_set(limits, '$.repos[#]', CAST(?1 AS INTEGER)) " +
        "WHERE account_id IN (SELECT value FROM json_each(?2)) AND json_extract(limits, '$.makesRepos') = 1 " +
        "AND json_type(limits, '$.repos') = 'array' " +
        "AND NOT EXISTS (SELECT 1 FROM json_each(limits, '$.repos') r WHERE r.value = ?1) RETURNING account_id",
      repoId,
      ids,
    )
    .toArray();
}

/**
 * The repositories here `agentId` made go, and the admin role making them gave it on each: revoked or
 * retired, it holds nothing of them if it's restored. Two statements however many it made.
 */
function deleteMadeRepos(sql: SqlStorage, agentId: number): void {
  sql
    .exec(
      "DELETE FROM access WHERE account_id = ? AND repo_id IN (SELECT repo_id FROM agent_made_repos WHERE agent_id = ?) RETURNING repo_id",
      agentId,
      agentId,
    )
    .toArray();
  sql
    .exec(
      "DELETE FROM agent_made_repos WHERE agent_id = ? RETURNING repo_id",
      agentId,
    )
    .toArray();
}

/** `repoId` left this home (purged, or moved away): the agents that made it, whose rows went. */
function deleteMadeRepo(sql: SqlStorage, repoId: number): number[] {
  return sql
    .exec<{ agentId: number }>(
      "DELETE FROM agent_made_repos WHERE repo_id = ? RETURNING agent_id AS agentId",
      repoId,
    )
    .toArray()
    .map((r) => r.agentId);
}

/** An agent's grant as auth sent it (`given`, else `limits`); undefined without a row. */
function selectGiven(
  sql: SqlStorage,
  agentId: number,
): string | null | undefined {
  return sql
    .exec<{ given: string | null }>(
      "SELECT COALESCE(given, limits) AS given FROM agent_grants WHERE account_id = ?",
      agentId,
    )
    .toArray()[0]?.given;
}

/**
 * Set an agent's effective limits, its grant as given with what it made, keeping its version. The
 * grant as given is kept beside them first (`given`, where it was the same as `limits`), so what it
 * made is never taken for what it was given.
 */
function updateLimits(
  sql: SqlStorage,
  agentId: number,
  limits: string | null,
): void {
  sql
    .exec(
      "UPDATE agent_grants SET given = COALESCE(given, limits), limits = ? WHERE account_id = ? RETURNING account_id",
      limits,
      agentId,
    )
    .toArray();
}

/** The repositories here `agentId` made, or an agent it started did. */
function selectMadeRepos(sql: SqlStorage, agentId: number): number[] {
  return sql
    .exec<{ repoId: number }>(
      "SELECT repo_id AS repoId FROM agent_made_repos WHERE agent_id = ? ORDER BY repo_id",
      agentId,
    )
    .toArray()
    .map((r) => r.repoId);
}

function deleteAgentKeys(sql: SqlStorage, agentId: number): void {
  sql
    .exec(
      "DELETE FROM agent_keys WHERE agent_id = ? RETURNING repo_id",
      agentId,
    )
    .toArray();
}

/** Whether any agent below `agentId` was ever given a key. One whose chain isn't kept counts as below. */
function hasAgentKeysBelow(sql: SqlStorage, agentId: number): boolean {
  return (
    sql
      .exec(
        "SELECT k.agent_id FROM agent_keys k LEFT JOIN accounts a ON a.account_id = k.agent_id " +
          "WHERE k.agent_id <> ? AND (a.chain IS NULL OR json_type(a.chain) <> 'array' OR " +
          "EXISTS (SELECT 1 FROM json_each(a.chain) WHERE value = ?)) LIMIT 1",
        agentId,
        agentId,
      )
      .toArray().length > 0
  );
}

/** The repositories where the agent was ever given a key, by id past `after`, up to `limit`. */
function selectAgentKeys(
  sql: SqlStorage,
  agentId: number,
  after: number,
  limit: number,
): readonly number[] {
  return sql
    .exec<{ repoId: number }>(
      "SELECT repo_id AS repoId FROM agent_keys WHERE agent_id = ? AND repo_id > ? ORDER BY repo_id LIMIT ?",
      agentId,
      after,
      limit,
    )
    .toArray()
    .map((row) => row.repoId);
}

/** An agent's grant row here; undefined when none was delivered. */
function selectGrant(sql: SqlStorage, accountId: number): GrantRow | undefined {
  const row = sql
    .exec<StoredGrantRow>(
      "SELECT " + GRANT_COLUMNS + " FROM agent_grants WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : grantRowOf(row);
}

export type {
  LoginKey,
  GroupKey,
  RankSql,
  RankedGrant,
  CountsRow,
  AccessRow,
  GrantRow,
  InvitationRow,
  MemberRow,
  Rank,
  RankOptions,
  TeamRow,
};
export {
  deleteMadeRepo,
  grantRankOn,
  deleteMadeRepos,
  selectGiven,
  updateLimits,
  insertMadeRepo,
  selectMadeRepos,
  limitsInForce,
  listAccess,
  reachMigrations as migrations,
  selectAgentHome,
  repoWindowEnd,
  rankedRepos,
  putAgentHome,
  repoGrants,
  rankOf,
  roleAt,
  reachRank as rank,
  rankOn,
  putMember,
  removeMember,
  selectMember,
  memberAgentsOf,
  listMembers,
  listMembersByLogin,
  oldestMemberLogin,
  loginAsked,
  selectLoginsDue,
  setLoginsDue,
  setMemberLogin,
  staleMemberLogins,
  lowestRank,
  chainRankOn,
  publicRankOn,
  inherits,
  isShutOut,
  isShutOutAnywhere,
  listShutOut,
  shutOut,
  PUBLIC_RANK,
  selectBase,
  selectCounts,
  teamsBySlugs,
  teamsByIds,
  whichMembers,
  putBase,
  insertTeam,
  invitationsMadeToday,
  noteInvitationMade,
  putTeam,
  selectTeam,
  selectTeamBySlug,
  removeTeam,
  listTeams,
  putTeamMember,
  removeTeamMember,
  listTeamMembers,
  selectTeamMemberRole,
  slugWasAnotherTeams,
  teamsOf,
  ownsHere,
  hasAccess,
  putTeamGrant,
  selectTeamGrant,
  removeTeamGrant,
  repoTeams,
  teamRepos,
  countsItself,
  putAccess,
  removeAccess,
  selectAccess,
  patterns,
  candidates,
  administrators,
  loginsWindowEnd,
  peopleByLogin,
  peopleInOrder,
  loginsBetween,
  directAbove,
  teamAbove,
  accountsOf,
  teamSources,
  repoOwner,
  putInvitation,
  selectInvitation,
  removeInvitation,
  removeOrgInvitationOf,
  removeRepoInvitationOf,
  selectRepoInvitations,
  listInvitations,
  putGrant,
  hasAgentKeysBelow,
  deleteAgentKeys,
  insertAgentKeys,
  selectAgentKeys,
  selectGrant,
  clearRetired,
  setRetired,
};
