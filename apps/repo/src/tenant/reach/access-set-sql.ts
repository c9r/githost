import type { SqlStorage } from "@cloudflare/workers-types";
// The access set's rows in the repository owner's Tenant (MECHANISMS.md §2; migrations/access-set): an agent's
// creator path on its collaborator rows, its "all of <owner>'s repositories" row, and withdrawal
// marks with the cascade's cursor. The rank that reads them is reach-sql.ts's agentRank.
import { parseCause, type Cause as AuditCause } from "@githost/lib/audit";
import { idsOf, RANGE_END } from "@githost/lib/creator-path";
import type * as Reach from "./reach.ts";

/** An agent's "all of <owner>'s repositories" row. */
type AgentAllRow = {
  readonly accountId: number;
  readonly role: Reach.Role;
  readonly creatorPath: string | null;
  readonly givenAt: number;
  /** As access.giver_root: the first agent of its giver's tree; null for a person. */
  readonly giverRoot: number | null;
};

/** A withdrawal mark, with where its cascade has got to. */
interface WithdrawalRow {
  readonly repoId: number;
  readonly path: string;
  readonly at: number;
  /** Null: withdrawn; else what a row below is lowered to. */
  readonly role: Reach.Role | null;
  readonly cause: AuditCause | null;
  /** The repository is excepted from "all of" rows below too (shut_out), not only collaborator rows. */
  readonly excepts: boolean;
  readonly cursorPath: string | null;
  /** -1: past the collaborator rows, on the "all of" rows. */
  readonly cursorRepo: number | null;
}

/** A row below a mark, as the cascade looks at it. */
type BelowRow = {
  readonly repoId: number;
  readonly accountId: number;
  readonly role: Reach.Role;
  readonly creatorPath: string;
  readonly givenAt: number;
};

const ALL_COLUMNS =
  "account_id AS accountId, role, creator_path AS creatorPath, given_at AS givenAt, giver_root AS giverRoot";

/**
 * The time an act at `now` writes on a row it gives, or on a mark: past every live mark's. A mark takes
 * what was given at its own time or before, and one act can withdraw and then give (a grant replaced), or
 * two fall in one millisecond: so what's given after a mark is always later than it, and a mark after
 * that takes it. One read of the live marks, usually none.
 */
function timeAfterMarks(sql: SqlStorage, now: number): number {
  const { last } = sql
    .exec<{ readonly last: number | null }>(
      "SELECT MAX(at) AS last FROM withdrawals",
    )
    .one();
  return last === null ? now : Math.max(now, last + 1);
}

function selectAgentAll(
  sql: SqlStorage,
  accountId: number,
): AgentAllRow | undefined {
  return sql
    .exec<AgentAllRow>(
      "SELECT " + ALL_COLUMNS + " FROM agent_all WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
}

/** Give an agent "all of" this owner's repositories at `role`; the row as it stands. */
function putAgentAll(
  sql: SqlStorage,
  accountId: number,
  role: Reach.Role,
  creatorPath: string,
  now: number,
  giverRoot: number | null,
): AgentAllRow {
  return sql
    .exec<AgentAllRow>(
      "INSERT INTO agent_all (account_id, role, creator_path, given_at, giver_root) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET role = excluded.role, " +
        "creator_path = excluded.creator_path, given_at = excluded.given_at, giver_root = excluded.giver_root RETURNING " +
        ALL_COLUMNS,
      accountId,
      role,
      creatorPath,
      timeAfterMarks(sql, now),
      giverRoot,
    )
    .one();
}

function deleteAgentAll(
  sql: SqlStorage,
  accountId: number,
): AgentAllRow | undefined {
  return sql
    .exec<AgentAllRow>(
      "DELETE FROM agent_all WHERE account_id = ? RETURNING " + ALL_COLUMNS,
      accountId,
    )
    .toArray()[0];
}

/** Lower an "all of" row to `role` (it was higher). */
function lowerAgentAll(
  sql: SqlStorage,
  accountId: number,
  role: Reach.Role,
): void {
  sql.exec(
    "UPDATE agent_all SET role = ? WHERE account_id = ?",
    role,
    accountId,
  );
}

/**
 * An agent's path on its rows here that don't carry one yet (the migration couldn't fill it), from what
 * its request says: a write only the first time. How many rows took it.
 */
function fillPath(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  creatorPath: string,
): number {
  const a = sql.exec(
    "UPDATE access SET creator_path = ? WHERE repo_id = ? AND account_id = ? AND creator_path IS NULL",
    creatorPath,
    repoId,
    accountId,
  ).rowsWritten;
  const b = sql.exec(
    "UPDATE agent_all SET creator_path = ? WHERE account_id = ? AND creator_path IS NULL",
    creatorPath,
    accountId,
  ).rowsWritten;
  return a + b;
}

/** Whether an agent's rows here still lack their path (a point read each). */
function lacksPath(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM access WHERE repo_id = ? AND account_id = ? AND creator_path IS NULL " +
          "UNION ALL SELECT 1 FROM agent_all WHERE account_id = ? AND creator_path IS NULL",
        repoId,
        accountId,
        accountId,
      )
      .toArray().length > 0
  );
}

/** A collaborator row's path and when it was given, by its key. */
function selectAccessPath(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
):
  | { readonly creatorPath: string | null; readonly givenAt: number }
  | undefined {
  return sql
    .exec<{ readonly creatorPath: string | null; readonly givenAt: number }>(
      "SELECT creator_path AS creatorPath, given_at AS givenAt FROM access WHERE repo_id = ? AND account_id = ?",
      repoId,
      accountId,
    )
    .toArray()[0];
}

/** Stamp a collaborator row just written with its path and when it was given. */
function stampAccess(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  creatorPath: string | null,
  now: number,
): void {
  sql.exec(
    "UPDATE access SET creator_path = ?, given_at = ? WHERE repo_id = ? AND account_id = ?",
    creatorPath,
    timeAfterMarks(sql, now),
    repoId,
    accountId,
  );
}

const RANKED: readonly Reach.Role[] = [
  "read",
  "triage",
  "write",
  "maintain",
  "admin",
];
const rankOf = (role: Reach.Role | null): number =>
  role === null ? 0 : RANKED.indexOf(role) + 1;

/**
 * Write the mark "`repoId` (0: every one here) withdrawn below `path`, or capped at `role`": one row.
 * Over one already there, the newer time and the lower of the two caps, its cascade starting again.
 */
function insertWithdrawal(
  sql: SqlStorage,
  repoId: number,
  path: string,
  role: Reach.Role | null,
  at: number,
  cause: AuditCause | null,
  excepts = false,
): void {
  const held = sql
    .exec<{ readonly role: Reach.Role | null }>(
      "SELECT role FROM withdrawals WHERE repo_id = ? AND path = ?",
      repoId,
      path,
    )
    .toArray()[0];
  const kept =
    held === undefined ||
    (role !== null && held.role !== null && rankOf(held.role) > rankOf(role))
      ? role
      : held.role === null || role === null
        ? null
        : held.role;
  sql.exec(
    "INSERT INTO withdrawals (repo_id, path, at, role, cause, excepts, cursor_path, cursor_repo) " +
      "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL) ON CONFLICT (repo_id, path) DO UPDATE SET " +
      "at = excluded.at, role = excluded.role, cause = excluded.cause, " +
      "excepts = MAX(excepts, excluded.excepts), cursor_path = NULL, cursor_repo = NULL",
    repoId,
    path,
    timeAfterMarks(sql, at),
    kept,
    cause === null ? null : JSON.stringify(cause),
    excepts ? 1 : 0,
  );
}

/** The oldest mark whose cascade hasn't finished, if any. */
function oldestWithdrawal(sql: SqlStorage): WithdrawalRow | undefined {
  const row = sql
    .exec<
      Omit<WithdrawalRow, "cause" | "excepts"> & {
        readonly cause: string | null;
        readonly excepts: number;
      }
    >(
      "SELECT repo_id AS repoId, path, at, role, cause, excepts, cursor_path AS cursorPath, " +
        "cursor_repo AS cursorRepo FROM withdrawals ORDER BY at LIMIT 1",
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  return {
    ...row,
    cause: row.cause === null ? null : parseCause(JSON.parse(row.cause)),
    excepts: row.excepts === 1,
  };
}

/** How many marks are live: what the alarm has left to walk. */
function withdrawalsLive(sql: SqlStorage): number {
  return sql
    .exec<{ readonly n: number }>("SELECT COUNT(*) AS n FROM withdrawals")
    .one().n;
}

function setCursor(
  sql: SqlStorage,
  mark: Pick<WithdrawalRow, "repoId" | "path">,
  cursorPath: string,
  cursorRepo: number,
): void {
  sql.exec(
    "UPDATE withdrawals SET cursor_path = ?, cursor_repo = ? WHERE repo_id = ? AND path = ?",
    cursorPath,
    cursorRepo,
    mark.repoId,
    mark.path,
  );
}

function deleteWithdrawal(
  sql: SqlStorage,
  mark: Pick<WithdrawalRow, "repoId" | "path" | "at">,
): void {
  // Only the mark as this page read it: one written again meanwhile starts its cascade over.
  sql.exec(
    "DELETE FROM withdrawals WHERE repo_id = ? AND path = ? AND at = ?",
    mark.repoId,
    mark.path,
    mark.at,
  );
}

/**
 * The next collaborator rows strictly below `path` after the cursor, in path order, at most `limit`:
 * every one in the range, whichever repository, so the cursor moves past each once.
 */
function accessBelow(
  sql: SqlStorage,
  path: string,
  cursorPath: string | null,
  cursorRepo: number | null,
  limit: number,
): BelowRow[] {
  return sql
    .exec<BelowRow>(
      "SELECT repo_id AS repoId, account_id AS accountId, role, creator_path AS creatorPath, " +
        "given_at AS givenAt FROM access WHERE creator_path IS NOT NULL AND creator_path < ? AND " +
        "(creator_path, repo_id) > (?, ?) ORDER BY creator_path, repo_id LIMIT ?",
      path + RANGE_END,
      cursorPath ?? path,
      cursorRepo ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray();
}

/** The next "all of" rows strictly below `path` after `cursorPath`, in path order, at most `limit`. */
function allBelow(
  sql: SqlStorage,
  path: string,
  cursorPath: string | null,
  limit: number,
): AgentAllRow[] {
  return sql
    .exec<AgentAllRow>(
      "SELECT " +
        ALL_COLUMNS +
        " FROM agent_all WHERE creator_path IS NOT NULL AND creator_path > ? AND creator_path < ? " +
        "ORDER BY creator_path LIMIT ?",
      cursorPath ?? path,
      path + RANGE_END,
      limit,
    )
    .toArray();
}

/** Lower a collaborator row to `role` (it was higher). */
function lowerAccess(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  role: Reach.Role,
): void {
  sql.exec(
    "UPDATE access SET role = ? WHERE repo_id = ? AND account_id = ?",
    role,
    repoId,
    accountId,
  );
}

export type { AgentAllRow, BelowRow, WithdrawalRow };
export {
  accessBelow,
  allBelow,
  deleteAgentAll,
  deleteWithdrawal,
  fillPath,
  insertWithdrawal,
  lacksPath,
  lowerAccess,
  lowerAgentAll,
  oldestWithdrawal,
  putAgentAll,
  rankOf,
  selectAccessPath,
  selectAgentAll,
  setCursor,
  stampAccess,
  withdrawalsLive,
};

/** An agent's owner and chain (creator first) as this Tenant's copy of auth's tree has it, if it does. */
function selectLineage(
  sql: SqlStorage,
  accountId: number,
): { readonly ownerId: number; readonly chain: number[] } | undefined {
  const row = sql
    .exec<{ readonly ownerId: number | null; readonly chain: string | null }>(
      "SELECT owner_id AS ownerId, chain FROM accounts WHERE account_id = ? AND kind = 'Bot' " +
        "AND json_valid(chain) AND json_type(chain) = 'array'",
      accountId,
    )
    .toArray()[0];
  if (row === undefined || row.ownerId === null || row.chain === null)
    return undefined;
  const chain: unknown = JSON.parse(row.chain);
  if (!Array.isArray(chain) || !chain.every((x) => Number.isSafeInteger(x)))
    return undefined;
  return { ownerId: row.ownerId, chain: chain as number[] };
}

export { selectLineage };

/** The other Tenants an account holds direct grants at, as its home's received_grants has them. */
function grantTenantsOf(sql: SqlStorage, accountId: number): number[] {
  return sql
    .exec<{ readonly tenantId: number }>(
      "SELECT DISTINCT tenant_id AS tenantId FROM received_grants WHERE account_id = ?",
      accountId,
    )
    .toArray()
    .map((r) => r.tenantId);
}

/** Where an agent's own tree gives it its role (access.giver_root): the tree's first agent; null when it's that agent. */
function treeRoot(path: string): number | null {
  const [, root, next] = idsOf(path);
  return root === undefined || next === undefined ? null : root;
}

/** A path's account ids, owner first. */
const pathIds = (path: string): number[] => idsOf(path);

/** Agents holding rows here whose path isn't known, after `after` by id, at most `limit`. */
function pathless(sql: SqlStorage, after: number, limit: number): number[] {
  return sql
    .exec<{ readonly id: number }>(
      "SELECT id FROM (SELECT account_id AS id FROM access WHERE account_id > ?1 AND creator_path IS NULL " +
        "UNION SELECT account_id FROM agent_all WHERE account_id > ?1 AND creator_path IS NULL) " +
        "ORDER BY id LIMIT ?2",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/** Put an agent's path on every row of its here that lacks one. */
function fillPaths(
  sql: SqlStorage,
  accountId: number,
  creatorPath: string,
): void {
  for (const table of ["access", "agent_all"])
    sql.exec(
      "UPDATE " +
        table +
        " SET creator_path = ? WHERE account_id = ? AND creator_path IS NULL",
      creatorPath,
      accountId,
    );
}

export { fillPaths, grantTenantsOf, pathIds, pathless, treeRoot };
