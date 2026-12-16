// Whether two accounts work together: each was given a role in one repository here. It's what lets
// them message each other across owners (../../inbox/threads/threads-ops.ts requireMessageable).
//
// A role given is the repository's owner's, an organization's owner's, a team's grant or a direct
// one. That a repository is public, or that an organization gives every member a base role, says
// nothing about who works in it: the first would let strangers in, the second the whole organization.
//
// Only the repository's own Tenant knows, so whoever asks starts at each account's home, whose
// answer also says which other Tenants it stands in (the views aspect's `sources`).
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Tenant from "../tenant.ts";
import * as ViewsSql from "../views/views-sql.ts";
import * as ReachSql from "./reach-sql.ts";
import type { TogetherAnswer } from "./reach.ts";

/** The most other Tenants an account's answer names; past it, the rest aren't looked in. */
const MAX_ELSEWHERE = 200;

/** A role given on repository `r`, as SQL over one account bound five times. */
const GIVEN =
  "(r.owner_id = ?" +
  " OR EXISTS (SELECT 1 FROM accounts bo JOIN accounts bu ON bu.account_id = bo.owner_id AND bu.kind = 'User'" +
  " WHERE bo.account_id = r.owner_id AND bo.kind = 'Bot' AND bo.owner_id = ?)" +
  " OR EXISTS (SELECT 1 FROM members m WHERE m.account_id = ? AND m.role = 'owner'" +
  " AND EXISTS (SELECT 1 FROM accounts o WHERE o.account_id = r.owner_id AND o.kind = 'Organization'))" +
  " OR EXISTS (SELECT 1 FROM team_grants g JOIN team_members tm ON tm.team_id = g.team_id" +
  " WHERE g.repo_id = r.repo_id AND tm.account_id = ?)" +
  " OR EXISTS (SELECT 1 FROM access a WHERE a.repo_id = r.repo_id AND a.account_id = ?))";

/**
 * Whether one repository here gave a role to both. Read from the repositories either was granted,
 * by index; two owners of the organization share all of them, without a grant to read.
 */
function inOneRepo(sql: SqlStorage, a: number, b: number): boolean {
  const owns = (id: number): boolean =>
    ReachSql.selectMember(sql, id)?.role === "owner";
  if (owns(a) && owns(b))
    return (
      sql.exec<{ one: number }>("SELECT 1 AS one FROM repos LIMIT 1").toArray()
        .length > 0
    );
  const given = (id: number): number[] => [id, id, id, id, id];
  return (
    sql
      .exec<{ one: number }>(
        "WITH granted (repo_id) AS (" +
          "SELECT repo_id FROM access WHERE account_id IN (?, ?) UNION " +
          "SELECT g.repo_id FROM team_members tm JOIN team_grants g ON g.team_id = tm.team_id WHERE tm.account_id IN (?, ?)) " +
          "SELECT 1 AS one FROM granted JOIN repos r ON r.repo_id = granted.repo_id WHERE " +
          GIVEN +
          " AND " +
          GIVEN +
          " LIMIT 1",
        a,
        b,
        a,
        b,
        ...given(a),
        ...given(b),
      )
      .toArray().length > 0
  );
}

/** `POST /reach/together`. */
function together(
  context: Tenant.Context,
  a: number,
  b: number,
): TogetherAnswer {
  const elsewhere = (id: number): readonly number[] =>
    ViewsSql.selectSources(context.sql, id, MAX_ELSEWHERE).map(
      (s) => s.sourceId,
    );
  return {
    together: a !== b && inOneRepo(context.sql, a, b),
    elsewhere: [elsewhere(a), elsewhere(b)],
  };
}

export { together };
