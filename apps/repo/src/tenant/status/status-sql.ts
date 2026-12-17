// The status aspect's table (migrations/status): rows are added and read, and change only by being
// removed, which empties their words.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/status/0001-status.sql";
import migration0002 from "../../../migrations/status/0002-removed.sql";
import migration0003 from "../../../migrations/status/0003-assuming.sql";
import migration0004 from "../../../migrations/status/0004-answered.sql";
import migration0005 from "../../../migrations/status/0005-no-answered.sql";
import type * as Status from "./status.ts";

const statusMigrations: readonly Migration[] = [
  { aspect: "status", version: 1, name: "status", sql: migration0001 },
  { aspect: "status", version: 2, name: "removed", sql: migration0002 },
  { aspect: "status", version: 3, name: "assuming", sql: migration0003 },
  { aspect: "status", version: 4, name: "answered", sql: migration0004 },
  { aspect: "status", version: 5, name: "no-answered", sql: migration0005 },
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
  readonly assuming: string;
  readonly removedBy: number | null;
  readonly removedAt: number | null;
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
  "issue_number AS issueNumber, issue_path AS issuePath, assuming, removed_by AS removedBy, removed_at AS removedAt, " +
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

/** The same belief, said again: the same words, whatever their case. */
const sameWords = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

function fromRow(row: StatusRow): Status.Val {
  const assuming: unknown = JSON.parse(row.assuming);
  return {
    id: row.id,
    at: row.at,
    agentId: row.agentId,
    session: row.session,
    text: row.text,
    issue: issueOf(row),
    assuming: Array.isArray(assuming)
      ? assuming.filter((a): a is string => typeof a === "string")
      : [],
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
  };
}

/** Who speaks, and when: what githost adds to the agent's own words. */
interface StatusSaid extends Status.Say {
  readonly at: number;
  readonly agentId: number;
  readonly creatorId: number | null;
  readonly session: string | null;
}

/** What an issue is in the table; nulls for a status that named none. */
const issueColumns = (issue: Status.Issue | null) =>
  [
    issue?.repoId ?? null,
    issue !== null && "number" in issue ? issue.number : null,
    issue !== null && "path" in issue ? issue.path : null,
  ] as const;

/** An agent's statuses on one issue (or on none) that were assuming something. */
const ASSUMING_ON =
  "agent_id = ? AND issue_repo_id IS ? AND issue_number IS ? AND issue_path IS ? AND assuming <> '[]'";

/** The last status an agent said on an issue that was assuming something. */
function selectLastAssuming(
  sql: SqlStorage,
  agentId: number,
  issue: Status.Issue | null,
): StatusRow | undefined {
  return sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status INDEXED BY status_assuming WHERE " +
        ASSUMING_ON +
        " ORDER BY seq DESC LIMIT 1",
      agentId,
      ...issueColumns(issue),
    )
    .toArray()[0];
}

/**
 * The beliefs of `last` that `assuming` no longer says: what the agent is asked about, once, as it
 * says the status that dropped them.
 */
function droppedFrom(
  last: Status.Val,
  assuming: readonly string[],
): Status.Dropped[] {
  return last.assuming.flatMap((belief, i) =>
    assuming.some((a) => sameWords(a, belief))
      ? []
      : [{ status: last.id, n: i + 1, belief }],
  );
}

const sameBelief = (a: Status.Belief, b: Status.Belief): boolean =>
  a.status === b.status && a.n === b.n;

/**
 * Keep what an agent said. When its status just before was its last on this issue to assume something, the beliefs this one drops are
 * returned to be asked about: only then, so each is asked about once.
 */
function insertStatus(sql: SqlStorage, said: StatusSaid): Status.Said {
  const { issue } = said;
  const lastRow = selectLastAssuming(sql, said.agentId, issue);
  const last = lastRow === undefined ? undefined : fromRow(lastRow);
  const previous = sql
    .exec<{ seq: number | null }>(
      "SELECT MAX(seq) AS seq FROM status INDEXED BY status_agent WHERE agent_id = ?",
      said.agentId,
    )
    .one().seq;
  const unsaid =
    last !== undefined && last.id === previous
      ? droppedFrom(last, said.assuming)
      : [];
  const dropped = unsaid.filter(
    (d) => !said.answers.some((a) => sameBelief(a, d)),
  );
  const notDropped = said.answers.filter(
    (a) => !unsaid.some((d) => sameBelief(a, d)),
  );
  const kept = fromRow(
    sql
      .exec<StatusRow>(
        "INSERT INTO status (at, agent_id, creator_id, session, text, issue_repo_id, issue_repo, " +
          "issue_number, issue_path, assuming) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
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
        JSON.stringify(said.assuming),
      )
      .one(),
  );
  return { ...kept, dropped, notDropped };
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
    "UPDATE status SET text = '', assuming = '[]', removed_by = ?, removed_at = ? " +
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

/**
 * The newest status of each agent `creatorId` made, newest first, at most `limit` of them; one
 * that removed its newest says nothing. One range of status_creator.
 */
function selectMadeNow(
  sql: SqlStorage,
  creatorId: number,
  limit: number,
): Status.Val[] {
  return sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status WHERE seq IN (SELECT MAX(seq) FROM status INDEXED BY status_creator " +
        "WHERE creator_id = ? GROUP BY agent_id) ORDER BY seq DESC LIMIT ?",
      creatorId,
      limit,
    )
    .toArray()
    .map(fromRow)
    .filter((s) => s.removed === null);
}

/** The last status before `s.seq` of the same agent, on the same issue, that was assuming something. */
const EARLIER =
  "SELECT MAX(e.seq) FROM status e INDEXED BY status_assuming WHERE e.agent_id = s.agent_id " +
  "AND e.issue_repo_id = s.issue_repo_id AND e.issue_number IS s.issue_number " +
  "AND e.issue_path IS s.issue_path AND e.seq < s.seq AND e.assuming <> '[]'";

/**
 * For each agent's newest status (the caller bounds them) that named an issue and no longer says what it
 * was assuming, its agent's last one there that did: one index seek each. None where its guesses
 * were asked about: insertStatus asks about a dropped belief exactly when the agent's very next status is
 * on the same issue, and the agent says how it turned out in its own words (the status after, or
 * `answers`). What's left is a guess dropped without being asked about, as when the agent spoke of
 * another issue in between: the case this exists for (one more index seek each).
 */
function selectEarlier(
  sql: SqlStorage,
  latest: ReadonlyMap<number, Status.Val>,
): Map<number, Status.Val> {
  const rows = sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status WHERE seq IN (SELECT (" +
        EARLIER +
        ") FROM json_each(?) j JOIN status s ON s.seq = j.value " +
        "WHERE s.issue_repo_id IS NOT NULL AND s.assuming = '[]' AND s.removed_at IS NULL)",
      JSON.stringify([...latest.values()].map((s) => s.id)),
    )
    .toArray();
  return new Map(
    rows
      .map(fromRow)
      .flatMap((e) => (askedAbout(sql, e) ? [] : [[e.agentId, e] as const])),
  );
}

/** Whether `e`'s dropped beliefs were asked about: the agent's next status after it is on the same issue. */
function askedAbout(sql: SqlStorage, e: Status.Val): boolean {
  const next = sql
    .exec<{
      repoId: number | null;
      number: number | null;
      path: string | null;
    }>(
      "SELECT issue_repo_id AS repoId, issue_number AS number, issue_path AS path FROM status " +
        "INDEXED BY status_agent WHERE agent_id = ? AND seq > ? ORDER BY seq LIMIT 1",
      e.agentId,
      e.id,
    )
    .toArray()[0];
  const { issue } = e;
  if (next === undefined || issue === null) return false;
  return (
    next.repoId === issue.repoId &&
    next.number === ("number" in issue ? issue.number : null) &&
    next.path === ("path" in issue ? issue.path : null)
  );
}

export {
  EARLIER,
  statusMigrations as migrations,
  insertStatus as insert,
  listStatuses as list,
  listStatusesOf as listOf,
  removeStatus as remove,
  selectEarlier,
  selectLatest,
  selectMadeNow,
  selectNow,
  selectStatus as select,
};
