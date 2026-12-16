// The status aspect's table (migrations/status): rows are added and read, and change only by being
// removed, which empties their words.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/status/0001-status.sql";
import migration0002 from "../../../migrations/status/0002-removed.sql";
import migration0003 from "../../../migrations/status/0003-assuming.sql";
import migration0004 from "../../../migrations/status/0004-answered.sql";
import migration0005 from "../../../migrations/status/0005-settled.sql";
import * as Guesses from "./guesses.ts";
import type * as Status from "./status.ts";

const statusMigrations: readonly Migration[] = [
  { aspect: "status", version: 1, name: "status", sql: migration0001 },
  { aspect: "status", version: 2, name: "removed", sql: migration0002 },
  { aspect: "status", version: 3, name: "assuming", sql: migration0003 },
  { aspect: "status", version: 4, name: "answered", sql: migration0004 },
  { aspect: "status", version: 5, name: "settled", sql: migration0005 },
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
  readonly answered: string;
  readonly settled: string;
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
  "(SELECT json_object('moment', t.moment, 'why', t.why, 'until', t.until, 'detail', t.detail, 'at', t.at) " +
  "FROM timeline_session t INDEXED BY timeline_session_of WHERE t.account_id = status.agent_id " +
  "AND t.session = status.session ORDER BY t.at DESC, t.seq DESC LIMIT 1) AS sessionNow";

/** The agent's newest session moment, whichever session: one seek of the index on (account, at). */
const AGENT_NOW =
  "(SELECT json_object('session', t.session, 'moment', t.moment, 'why', t.why, 'until', t.until, " +
  "'detail', t.detail, 'at', t.at) " +
  "FROM timeline_session t INDEXED BY timeline_session_at WHERE t.account_id = status.agent_id " +
  "ORDER BY t.at DESC, t.seq DESC LIMIT 1) AS agentNow";

const COLUMNS =
  "seq AS id, at, agent_id AS agentId, session, text, issue_repo_id AS issueRepoId, issue_repo AS issueRepo, " +
  "issue_number AS issueNumber, issue_path AS issuePath, assuming, answered, settled, removed_by AS removedBy, removed_at AS removedAt, " +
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

/** Every mark kept on its guesses; readers are given the newest of each. */
const marksOf = (row: StatusRow): Status.Answered[] =>
  JSON.parse(row.answered) as Status.Answered[];

const guessedOf = (row: StatusRow): Guesses.Guessed<Status.Answered> => ({
  assuming: fromRow(row).assuming,
  marks: marksOf(row),
});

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
    answered: Guesses.newestMarks(marksOf(row)),
    // Written by settleStatus, from a body settle's parse checked.
    settled: JSON.parse(row.settled) as Status.Settled[],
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
interface StatusSaid extends Status.Def {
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

/** Statuses looked back through for the last one that said a guess. */
const LOOK_BACK = 20;

/** The last statuses an agent said on an issue that were assuming something, newest first. */
function selectLastAssuming(
  sql: SqlStorage,
  agentId: number,
  issue: Status.Issue | null,
): StatusRow[] {
  return sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status INDEXED BY status_assuming WHERE " +
        ASSUMING_ON +
        " ORDER BY seq DESC LIMIT " +
        String(LOOK_BACK),
      agentId,
      ...issueColumns(issue),
    )
    .toArray();
}

/** A guess repeated after it was answered, and before the agent moved on: statuses marked, at most. */
const REPEATS = 50;

/**
 * Mark a guess as answered, in its status and in those after it that say the same words on the same
 * issue; or, with no answer, take back what `repoId` said of it.
 */
function markAnswered(
  sql: SqlStorage,
  status: Status.Val,
  from: Status.AnsweredFrom,
): void {
  const words = status.assuming[from.n - 1];
  const belief = { status: status.id, n: from.n };
  const { answer, repoId } = from;
  const named = status.issue?.repoId === repoId;
  const rows = sql
    .exec<StatusRow>(
      "SELECT " +
        COLUMNS +
        " FROM status INDEXED BY status_assuming WHERE " +
        ASSUMING_ON +
        " AND seq >= ? ORDER BY seq LIMIT " +
        String(REPEATS),
      status.agentId,
      ...issueColumns(status.issue),
      status.id,
    )
    .toArray();
  for (const row of rows)
    sql.exec(
      "UPDATE status SET answered = ? WHERE seq = ?",
      JSON.stringify(
        answer === null
          ? Guesses.withoutMark(
              marksOf(row),
              belief,
              (m) => m.repoId === repoId,
            )
          : Guesses.withMark(
              guessedOf(row),
              words,
              {
                n: from.n,
                belief,
                repoId,
                at: answer.at,
                byId: named ? answer.byId : null,
              },
              (a, b) => a.repoId === b.repoId,
            ),
      ),
      row.id,
    );
}

/**
 * When a repository other than `repoId` last answered a guess, null when none has: what the
 * repository whose issue the status named is told.
 */
function answeredElsewhere(
  sql: SqlStorage,
  guess: Guesses.Ref,
  repoId: number,
): number | null {
  const row = sql
    .exec<StatusRow>(
      "SELECT " + COLUMNS + " FROM status WHERE seq = ?",
      guess.status,
    )
    .toArray()[0];
  const at = (row === undefined ? [] : marksOf(row))
    .filter(
      (m) =>
        m.belief.status === guess.status &&
        m.belief.n === guess.n &&
        m.repoId !== repoId,
    )
    .map((m) => m.at);
  return at.length === 0 ? null : Math.max(...at);
}

/**
 * The beliefs of `last` that `assuming` no longer says, and that nobody answered and the agent didn't
 * settle: what the agent is asked about, once, as it says the status that dropped them.
 */
function droppedFrom(
  last: Status.Val,
  assuming: readonly string[],
): Status.Dropped[] {
  return last.assuming.flatMap((belief, i) =>
    assuming.some((a) => Guesses.sameWords(a, belief)) ||
    last.answered.some((m) => m.n === i + 1) ||
    last.settled.some((m) => m.n === i + 1)
      ? []
      : [{ status: last.id, n: i + 1, belief }],
  );
}

/**
 * Keep what an agent said; a guess it repeats word for word keeps the mark of its answer. When its
 * status just before was its last on this issue to assume something, the beliefs this one drops are
 * returned to be asked about: only then, so each is asked about once.
 */
function insertStatus(sql: SqlStorage, said: StatusSaid): Status.Said {
  const { issue } = said;
  const before = selectLastAssuming(sql, said.agentId, issue);
  const answered =
    said.assuming.length === 0
      ? []
      : Guesses.carriedMarks(said.assuming, before.map(guessedOf));
  const lastRow = before[0];
  const last = lastRow === undefined ? undefined : fromRow(lastRow);
  const previous = sql
    .exec<{ seq: number | null }>(
      "SELECT MAX(seq) AS seq FROM status INDEXED BY status_agent WHERE agent_id = ?",
      said.agentId,
    )
    .one().seq;
  const dropped =
    last !== undefined && last.id === previous
      ? droppedFrom(last, said.assuming)
      : [];
  const kept = fromRow(
    sql
      .exec<StatusRow>(
        "INSERT INTO status (at, agent_id, creator_id, session, text, issue_repo_id, issue_repo, " +
          "issue_number, issue_path, assuming, answered) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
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
        JSON.stringify(answered),
      )
      .one(),
  );
  return { ...kept, dropped };
}

/**
 * Keep the agent's word on beliefs of its statuses, each replacing any it gave on that belief before:
 * the statuses changed, or the first that can't be settled (a status not the agent's, removed, or
 * without that belief), and then none is. The caller bounds them (MAX_ASSUMING).
 */
function settleStatuses(
  sql: SqlStorage,
  agentId: number,
  settles: readonly Status.Settle[],
  at: number,
): { readonly settled: Status.Val[] } | { readonly refused: Status.Settle } {
  const ids = [...new Set(settles.map((s) => s.status))];
  const found = new Map(
    ids.flatMap((id) => {
      const s = selectStatus(sql, id);
      return s === undefined ? [] : [[id, s] as const];
    }),
  );
  const refused = settles.find((s) => {
    const status = found.get(s.status);
    return (
      status === undefined ||
      status.agentId !== agentId ||
      status.removed !== null ||
      s.n > status.assuming.length
    );
  });
  if (refused !== undefined) return { refused };
  const settled = ids.flatMap((id) => {
    const status = found.get(id);
    if (status === undefined) return [];
    const mine = settles.filter((s) => s.status === id);
    const marks = [
      ...status.settled.filter((m) => !mine.some((s) => s.n === m.n)),
      ...mine.map((s) => ({ n: s.n, as: s.as, how: s.how, at })),
    ].toSorted((a, b) => a.n - b.n);
    sql.exec(
      "UPDATE status SET settled = ? WHERE seq = ?",
      JSON.stringify(marks),
      id,
    );
    return [{ ...status, settled: marks }];
  });
  return { settled };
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
    "UPDATE status SET text = '', assuming = '[]', answered = '[]', settled = '[]', removed_by = ?, removed_at = ? " +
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

/** The last status before `s.seq` of the same agent, on the same issue, that was assuming something. */
const EARLIER =
  "SELECT MAX(e.seq) FROM status e INDEXED BY status_assuming WHERE e.agent_id = s.agent_id " +
  "AND e.issue_repo_id = s.issue_repo_id AND e.issue_number IS s.issue_number " +
  "AND e.issue_path IS s.issue_path AND e.seq < s.seq AND e.assuming <> '[]'";

/**
 * For each agent's newest status (the caller bounds them) that named an issue and no longer says what it
 * was assuming, its agent's last one there that did: one index seek each. None where each of that
 * one's guesses had been answered before the agent spoke again.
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
    rows.map(fromRow).flatMap((e) => {
      const newest = latest.get(e.agentId);
      // A belief the agent settled itself is moved on from whenever it did: it says so.
      const open = {
        assuming: e.assuming,
        answered: [...e.answered, ...e.settled.map((m) => ({ n: m.n, at: 0 }))],
      };
      return newest !== undefined && Guesses.settledBy(open, newest.at)
        ? []
        : [[e.agentId, e] as const];
    }),
  );
}

export {
  EARLIER,
  statusMigrations as migrations,
  insertStatus as insert,
  answeredElsewhere,
  listStatuses as list,
  listStatusesOf as listOf,
  markAnswered,
  removeStatus as remove,
  selectEarlier,
  selectLatest,
  selectStatus as select,
  settleStatuses as settle,
};
