// The status aspect's table (migrations/status): rows are added and read, and change only by being
// removed, which empties their words.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/status/0001-status.sql";
import migration0002 from "../../../migrations/status/0002-removed.sql";
import migration0003 from "../../../migrations/status/0003-assuming.sql";
import migration0004 from "../../../migrations/status/0004-answered.sql";
import migration0005 from "../../../migrations/status/0005-no-answered.sql";
import migration0006 from "../../../migrations/status/0006-assuming-in-words.sql";
import migration0007 from "../../../migrations/status/0007-user-status.sql";
import type * as Status from "./status.ts";

const statusMigrations: readonly Migration[] = [
  { aspect: "status", version: 1, name: "status", sql: migration0001 },
  { aspect: "status", version: 2, name: "removed", sql: migration0002 },
  { aspect: "status", version: 3, name: "assuming", sql: migration0003 },
  { aspect: "status", version: 4, name: "answered", sql: migration0004 },
  { aspect: "status", version: 5, name: "no-answered", sql: migration0005 },
  {
    aspect: "status",
    version: 6,
    name: "assuming-in-words",
    sql: migration0006,
  },
  { aspect: "status", version: 7, name: "user-status", sql: migration0007 },
];

type StatusRow = {
  readonly id: number;
  readonly at: number;
  readonly agentId: number;
  readonly session: string | null;
  readonly text: string;
  readonly issueRepoId: number | null;
  readonly issueRepo: string | null;
  readonly issueNumber: number | null;
  readonly issuePath: string | null;
  readonly removedBy: number | null;
  readonly removedAt: number | null;
  readonly scope: "home" | "public" | "org";
  readonly scopeOrgId: number | null;
  /** JSON of its session's newest moment (SESSION_NOW), or null. */
  readonly sessionNow: string | null;
  /** JSON of the agent's newest moment, any session (AGENT_NOW), or null. */
  readonly agentNow: string | null;
};

/**
 * The status's session's newest moment (the timeline's timeline_session): one seek of its index on
 * (account, session), so every read of a status says whether the session it was said in is live.
 */
const SESSION_NOW =
  "(SELECT json_object('moment', t.moment, 'why', t.why, 'until', t.until, 'detail', t.detail, 'by', t.by_id, 'at', t.at) " +
  "FROM timeline_session t INDEXED BY timeline_session_of WHERE t.account_id = status.agent_id " +
  "AND t.session = status.session ORDER BY t.at DESC, t.seq DESC LIMIT 1) AS sessionNow";

/** The agent's newest session moment, whichever session: one seek of the index on (account, at). */
const AGENT_NOW =
  "(SELECT json_object('session', t.session, 'moment', t.moment, 'why', t.why, 'until', t.until, " +
  "'detail', t.detail, 'by', t.by_id, 'at', t.at) " +
  "FROM timeline_session t INDEXED BY timeline_session_at WHERE t.account_id = status.agent_id " +
  "ORDER BY t.at DESC, t.seq DESC LIMIT 1) AS agentNow";

const COLUMNS =
  "seq AS id, at, agent_id AS agentId, session, text, issue_repo_id AS issueRepoId, issue_repo AS issueRepo, " +
  "issue_number AS issueNumber, issue_path AS issuePath, removed_by AS removedBy, removed_at AS removedAt, " +
  "scope, scope_org_id AS scopeOrgId, " +
  SESSION_NOW +
  ", " +
  AGENT_NOW;

function issueOf(row: StatusRow): Status.Issue | null {
  if (row.issueRepoId === null || row.issueRepo === null) return null;
  const repository = { repoId: row.issueRepoId, repo: row.issueRepo };
  if (row.issueNumber !== null)
    return { ...repository, number: row.issueNumber };
  return row.issuePath === null ? null : { ...repository, path: row.issuePath };
}

function fromRow(row: StatusRow): Status.Val {
  return {
    id: row.id,
    at: row.at,
    agentId: row.agentId,
    session: row.session,
    text: row.text,
    issue: issueOf(row),
    // Written by SESSION_NOW from timeline_session's checked columns.
    sessionNow:
      row.sessionNow === null
        ? null
        : (JSON.parse(row.sessionNow) as Status.SessionNow),
    agentNow:
      row.agentNow === null
        ? null
        : (JSON.parse(row.agentNow) as Status.AgentNow),
    removed:
      row.removedBy === null || row.removedAt === null
        ? null
        : { by: row.removedBy, at: row.removedAt },
    scope:
      row.scope === "org" && row.scopeOrgId !== null
        ? { kind: "org", orgId: row.scopeOrgId }
        : row.scope === "public"
          ? { kind: "public" }
          : { kind: "home" },
  };
}

/** Who speaks, and when: what githost adds to the agent's own words. */
interface StatusSaid extends Status.Def {
  readonly at: number;
  readonly agentId: number;
  readonly creatorId: number | null;
  readonly session: string | null;
  /** GitHub's user status's own parts, when changeUserStatus said it; absent through `status`. */
  readonly user?: {
    readonly scope: Status.Scope;
    readonly emoji: string | null;
    readonly expiresAt: number | null;
    readonly limited: boolean;
  };
}

/** Keep what an agent (or, through changeUserStatus, a person) said. */
function insertStatus(sql: SqlStorage, said: StatusSaid): Status.Val {
  const { issue, user } = said;
  return fromRow(
    sql
      .exec<StatusRow>(
        "INSERT INTO status (at, agent_id, creator_id, session, text, issue_repo_id, issue_repo, " +
          "issue_number, issue_path, emoji, expires_at, limited, scope, scope_org_id) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
          COLUMNS,
        said.at,
        said.agentId,
        said.creatorId,
        said.session,
        said.text,
        issue?.repoId ?? null,
        issue?.repo ?? null,
        issue !== null && "number" in issue ? issue.number : null,
        issue !== null && "path" in issue ? issue.path : null,
        user?.emoji ?? null,
        user?.expiresAt ?? null,
        user?.limited === true ? 1 : 0,
        user?.scope.kind ?? "home",
        user?.scope.kind === "org" ? user.scope.orgId : null,
      )
      .one(),
  );
}

type UserRow = StatusRow & {
  readonly emoji: string | null;
  readonly expiresAt: number | null;
  readonly limited: number;
  /** The newest of its statuses it cleared (status_cleared), or null. */
  readonly clearedSeq: number | null;
};

/**
 * An account's newest status as its GitHub user status, unless it cleared it since, removed it, or it
 * expired by `now`: one seek of the account's index range and one of status_cleared.
 */
function selectUser(
  sql: SqlStorage,
  accountId: number,
  now: number,
): Status.UserVal | null {
  const row = sql
    .exec<UserRow>(
      "SELECT " +
        COLUMNS +
        ", emoji, expires_at AS expiresAt, limited, " +
        "(SELECT c.seq FROM status_cleared c WHERE c.account_id = status.agent_id) AS clearedSeq " +
        "FROM status INDEXED BY status_agent WHERE agent_id = ? ORDER BY seq DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  if (
    row === undefined ||
    row.removedAt !== null ||
    (row.clearedSeq !== null && row.id <= row.clearedSeq) ||
    (row.expiresAt !== null && row.expiresAt <= now)
  )
    return null;
  return {
    status: fromRow(row),
    emoji: row.emoji,
    expiresAt: row.expiresAt,
    limited: row.limited === 1,
  };
}

/** The account's statuses so far are no longer its user status: its newest is the mark. */
function clearUser(sql: SqlStorage, accountId: number, at: number): void {
  sql.exec(
    "INSERT INTO status_cleared (account_id, seq, at) " +
      "SELECT ?, COALESCE(MAX(seq), 0), ? FROM status WHERE agent_id = ? " +
      "ON CONFLICT (account_id) DO UPDATE SET seq = excluded.seq, at = excluded.at",
    accountId,
    at,
    accountId,
  );
}

function selectStatus(sql: SqlStorage, id: number): Status.Val | undefined {
  const row = sql
    .exec<StatusRow>("SELECT " + COLUMNS + " FROM status WHERE seq = ?", id)
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/** Empty one's words, keeping its place; the first removal stands. */
function removeStatus(
  sql: SqlStorage,
  id: number,
  removed: Status.Removed,
): void {
  sql.exec(
    "UPDATE status SET text = '', emoji = NULL, removed_by = ?, removed_at = ? " +
      "WHERE seq = ? AND removed_at IS NULL",
    removed.by,
    removed.at,
    id,
  );
}

/** Statuses newest first, older than `before`: each `of` reads one index range. */
function listStatuses(
  sql: SqlStorage,
  of: Status.Of,
  before: number | null,
  limit: number,
): Status.Val[] {
  const whose =
    of.kind === "agent"
      ? "agent_id = ? AND "
      : of.kind === "creator"
        ? "creator_id = ? AND "
        : "";
  return sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status WHERE " +
        whose +
        "seq < ? ORDER BY seq DESC LIMIT ?",
      ...(of.kind === "all" ? [] : [of.accountId]),
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/**
 * The statuses of `agentIds` (the caller bounds them) older than `before` by (at, seq), newest first:
 * the timeline's (timeline-ops.ts). An agent's statuses are few, so its index range is read from the
 * newest down.
 */
function listStatusesOf(
  sql: SqlStorage,
  agentIds: readonly number[],
  before: readonly [number, number],
  limit: number,
): Status.Val[] {
  return sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status WHERE agent_id IN (SELECT value FROM json_each(?)) AND (at, seq) < (?, ?) " +
        "ORDER BY at DESC, seq DESC LIMIT ?",
      JSON.stringify(agentIds),
      ...before,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/** The newest status of each of `agentIds` that has one: one index seek each (the caller bounds them). */
function selectLatest(
  sql: SqlStorage,
  agentIds: readonly number[],
): Map<number, Status.Val> {
  const rows = sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status WHERE seq IN (SELECT (SELECT MAX(s.seq) FROM status s WHERE s.agent_id = a.value) " +
        "FROM json_each(?) a)",
      JSON.stringify(agentIds),
    )
    .toArray();
  return new Map(rows.map((row) => [row.agentId, fromRow(row)]));
}

/** An agent's newest status, unless it removed it: where it stands now. One index seek. */
function selectNow(sql: SqlStorage, agentId: number): Status.Val | null {
  const s = selectLatest(sql, [agentId]).get(agentId);
  return s === undefined || s.removed !== null ? null : s;
}

export {
  statusMigrations as migrations,
  clearUser,
  selectUser,
  insertStatus as insert,
  listStatuses as list,
  listStatusesOf as listOf,
  removeStatus as remove,
  selectLatest,
  selectNow,
  selectStatus as select,
};
