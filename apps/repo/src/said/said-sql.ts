// The said aspect's table (migrations/said). Every read is one index range, a page at most.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/said/0001-said.sql";
import migration0002 from "../../migrations/said/0002-assuming.sql";
import migration0003 from "../../migrations/said/0003-answered.sql";
import * as Guesses from "../tenant/status/guesses.ts";
import type { Removed } from "../tenant/status/status.ts";
import type * as Said from "./said.ts";

const migrations: readonly Migration[] = [
  { aspect: "said", version: 1, name: "said", sql: migration0001 },
  { aspect: "said", version: 2, name: "assuming", sql: migration0002 },
  { aspect: "said", version: 3, name: "answered", sql: migration0003 },
];

type SaidRow = {
  readonly seq: number;
  readonly homeId: number;
  readonly statusId: number;
  readonly agentId: number;
  readonly at: number;
  readonly text: string;
  readonly number: number | null;
  readonly path: string | null;
  readonly assuming: string;
  readonly answered: string;
  readonly removedBy: number | null;
  readonly removedAt: number | null;
};

const COLUMNS =
  "seq, home_id AS homeId, status_id AS statusId, agent_id AS agentId, at, text, " +
  "issue_number AS number, issue_path AS path, assuming, answered, removed_by AS removedBy, removed_at AS removedAt";

/** Every mark kept on its guesses; readers are given the newest of each. */
const marksOf = (row: SaidRow): Said.Answered[] =>
  JSON.parse(row.answered) as Said.Answered[];

const guessedOf = (row: SaidRow): Guesses.Guessed<Said.Answered> => ({
  assuming: fromRow(row).assuming,
  marks: marksOf(row),
});

function fromRow(row: SaidRow): Said.Val {
  const assuming: unknown = JSON.parse(row.assuming);
  return {
    homeId: row.homeId,
    statusId: row.statusId,
    agentId: row.agentId,
    at: row.at,
    text: row.text,
    issue:
      row.number !== null
        ? { number: row.number }
        : row.path !== null
          ? { path: row.path }
          : null,
    assuming: Array.isArray(assuming)
      ? assuming.filter((a): a is string => typeof a === "string")
      : [],
    answered: Guesses.newestMarks(marksOf(row)),
    removed:
      row.removedBy === null || row.removedAt === null
        ? null
        : { by: row.removedBy, at: row.removedAt },
  };
}

/** What an issue is in the table. */
const issueColumns = (issue: Said.Issue | null) =>
  [
    issue !== null && "number" in issue ? issue.number : null,
    issue !== null && "path" in issue ? issue.path : null,
  ] as const;

/** An agent's statuses on one issue that were assuming something. */
const ASSUMING_ON =
  "agent_id = ? AND issue_number IS ? AND issue_path IS ? AND assuming <> '[]'";

/** Statuses looked back through for the last one that said a guess. */
const LOOK_BACK = 20;

/** The last statuses an agent said on an issue that were assuming something, newest first. */
function selectLastAssuming(
  sql: SqlStorage,
  agentId: number,
  issue: Said.Issue,
): SaidRow[] {
  return sql
    .exec<SaidRow>(
      "SELECT " +
        COLUMNS +
        " FROM said INDEXED BY said_assuming WHERE " +
        ASSUMING_ON +
        " ORDER BY seq DESC LIMIT " +
        String(LOOK_BACK),
      agentId,
      ...issueColumns(issue),
    )
    .toArray();
}

/** A guess repeated after it was answered: statuses marked, at most. */
const REPEATS = 50;

/**
 * Mark a guess as answered, in its status and in those after it that say the same words on the same
 * issue; or, with no answer, take the mark back. `path` null: another repository says so.
 */
function markAnswered(
  sql: SqlStorage,
  status: Said.Val,
  n: number,
  answer: Pick<Said.Answered, "at" | "path" | "byId"> | null,
  elsewhere: boolean,
): void {
  const words = status.assuming[n - 1];
  const belief = { status: status.statusId, n };
  const rows = sql
    .exec<SaidRow>(
      "SELECT " +
        COLUMNS +
        " FROM said INDEXED BY said_assuming WHERE " +
        ASSUMING_ON +
        " AND seq >= (SELECT seq FROM said WHERE home_id = ? AND status_id = ?) " +
        "ORDER BY seq LIMIT " +
        String(REPEATS),
      status.agentId,
      ...issueColumns(status.issue),
      status.homeId,
      status.statusId,
    )
    .toArray();
  for (const row of rows)
    sql.exec(
      "UPDATE said SET answered = ? WHERE seq = ?",
      JSON.stringify(
        answer === null
          ? Guesses.withoutMark(
              marksOf(row),
              belief,
              (m) => (m.path === null) === elsewhere,
            )
          : Guesses.withMark(
              guessedOf(row),
              words,
              { n, belief, ...answer },
              (a, b) => (a.path === null) === (b.path === null),
            ),
      ),
      row.seq,
    );
}

/**
 * Keep the copy, as the newest its agent said here; nothing where it's here already, or removed. A
 * guess it repeats word for word keeps the mark of its answer.
 */
function insert(sql: SqlStorage, agentId: number, def: Said.Def): void {
  if (select(sql, def) !== undefined) return;
  const answered =
    def.assuming.length === 0
      ? []
      : Guesses.carriedMarks(
          def.assuming,
          selectLastAssuming(sql, agentId, def.issue).map(guessedOf),
        );
  sql.exec(
    "UPDATE said SET newest = 0 WHERE agent_id = ? AND newest = 1",
    agentId,
  );
  sql.exec(
    "INSERT INTO said (home_id, status_id, agent_id, at, text, issue_number, issue_path, assuming, answered) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    def.homeId,
    def.statusId,
    agentId,
    def.at,
    def.text,
    ...issueColumns(def.issue),
    JSON.stringify(def.assuming),
    JSON.stringify(answered),
  );
}

function select(sql: SqlStorage, ref: Said.Ref): Said.Val | undefined {
  const row = sql
    .exec<SaidRow>(
      "SELECT " + COLUMNS + " FROM said WHERE home_id = ? AND status_id = ?",
      ref.homeId,
      ref.statusId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/**
 * Empty the words, keeping the place; the first removal stands. One the repository hasn't been given
 * yet is recorded as removed, so a copy still on its way isn't kept when it arrives.
 */
function remove(
  sql: SqlStorage,
  ref: Said.Ref,
  agentId: number,
  removed: Removed,
): void {
  sql.exec(
    "INSERT INTO said (home_id, status_id, agent_id, at, text, assuming, newest, removed_by, removed_at) " +
      "VALUES (?, ?, ?, ?, '', '[]', 0, ?, ?) ON CONFLICT (home_id, status_id) DO UPDATE SET " +
      "text = '', assuming = '[]', answered = '[]', removed_by = excluded.removed_by, removed_at = excluded.removed_at " +
      "WHERE removed_at IS NULL",
    ref.homeId,
    ref.statusId,
    agentId,
    removed.at,
    removed.by,
    removed.at,
  );
}

/** The index ranges an `of` reads, each a condition and what it binds. */
function rangesOf(
  of: Said.Of,
): readonly (readonly [string, readonly SqlStorageValue[]])[] {
  switch (of.kind) {
    case "issue":
      return [
        ...(of.number === undefined
          ? []
          : [["issue_number = ?", [of.number]] as const]),
        ...(of.path === undefined
          ? []
          : [["issue_path = ?", [of.path]] as const]),
      ];
    case "agent":
      return [["agent_id = ?", [of.agentId]]];
    case "newest":
      return [["newest = 1", []]];
    case "all":
      return [["TRUE", []]];
  }
}

/** The last status before `s.seq` of the same agent, on the same issue, that was assuming something. */
const EARLIER =
  "SELECT MAX(e.seq) FROM said e INDEXED BY said_assuming WHERE e.agent_id = s.agent_id " +
  "AND e.issue_number IS s.issue_number AND e.issue_path IS s.issue_path " +
  "AND e.seq < s.seq AND e.assuming <> '[]'";

/**
 * Each agent's newest, with what it was last assuming there when it no longer says: one seek each.
 * Not once each of those had been answered before it spoke again.
 */
function withEarlier(sql: SqlStorage, page: readonly SaidRow[]): Said.Val[] {
  const rows = sql
    .exec<SaidRow>(
      "SELECT " +
        COLUMNS +
        " FROM said WHERE seq IN (SELECT (" +
        EARLIER +
        ") FROM json_each(?) j JOIN said s ON s.seq = j.value " +
        "WHERE s.assuming = '[]' AND s.removed_at IS NULL)",
      JSON.stringify(page.map((r) => r.seq)),
    )
    .toArray();
  const earlier = new Map(rows.map((r) => [r.agentId, fromRow(r)]));
  return page.map((r) => {
    const before = earlier.get(r.agentId);
    return {
      ...fromRow(r),
      earlier:
        before === undefined || Guesses.settledBy(before, r.at) ? null : before,
    };
  });
}

/** Newest first, with one more than `limit` read of each range to know whether there's another page. */
function list(sql: SqlStorage, q: Said.Query): Said.List {
  const rows = rangesOf(q.of)
    .flatMap(([where, binds]) =>
      sql
        .exec<SaidRow>(
          "SELECT " +
            COLUMNS +
            " FROM said WHERE " +
            where +
            " AND seq < ? ORDER BY seq DESC LIMIT ?",
          ...binds,
          q.before ?? Number.MAX_SAFE_INTEGER,
          q.limit + 1,
        )
        .toArray(),
    )
    .toSorted((a, b) => b.seq - a.seq);
  const page = rows.slice(0, q.limit);
  return {
    statuses:
      q.of.kind === "newest" ? withEarlier(sql, page) : page.map(fromRow),
    next: rows.length > q.limit ? (page.at(-1)?.seq ?? null) : null,
  };
}

export { EARLIER, insert, list, markAnswered, migrations, remove, select };
