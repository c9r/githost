// The top of a repository's own order (GET /record/top): the open cards of its root board with the
// lowest ranks, as Home's "What comes first" shows them (apps/web lib/board-order.ts inRankOrder:
// ranked cards only, by rank, then project depth, then path). The board itself (record-board.ts)
// reads every card and sorts them, since its rank is compared as a number only when it looks like
// one. Here two expression indexes give the same order directly, so the read is a few seeks with a
// LIMIT whatever the number of issues (architect's bound for Home: ≤ 20 rows a repository):
//
// - numbered issues: issues_board_top, on (ISSUE_RANK, number) for open issues (migration
//   issues/0022). Rank is one order across every open column, so one seek.
// - issue files: record_files_top, on (FILE_STATE, FILE_RANK, path) for issue files (migration
//   record/0016). One seek a state that's open by the root's schema, and one for no state.
//
// The expressions are the board's own (its NUMERIC test, its `key[0]`-or-`key` front matter read),
// written with the default schema's keys, `state` and `rank`: an expression index serves only the
// expression it was made on. A root schema naming other keys gets `indexed: false`, and the caller
// reads the whole board instead. A partial index serves only a query whose WHERE implies the
// index's, so each query writes the index's condition literally (test/record-top.test.ts holds the
// plans to it, and to no sort of their own).
//
// Left out, as the board's open columns would have them: an issue file in a state the root's
// schema doesn't list (the board's "outside" columns), and one whose project's own schema names
// other states. Neither is in a top read by its index, and both are rare; the board shows them.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as RecordSchema from "./record-schema.ts";
import type * as Record_ from "./record.ts";

/** The most cards a top read answers. */
const TOP_MAX = 10;

/** SQL: whether the text `x` is a plain decimal (record-board.ts's NUMERIC, the same text). */
const numeric = (x: string): string => {
  const unsigned =
    "(CASE WHEN substr(" +
    x +
    ", 1, 1) = '-' THEN substr(" +
    x +
    ", 2) ELSE " +
    x +
    " END)";
  return (
    "(" +
    unsigned +
    " GLOB '[0-9]*' AND " +
    unsigned +
    " NOT GLOB '*[^0-9.]*' AND " +
    x +
    " NOT GLOB '*.*.*' AND " +
    x +
    " NOT GLOB '*.')"
  );
};

/** A front matter key's value as text, as the board reads it: the first of a list, or the value. */
const front = (key: string): string =>
  "CAST(COALESCE(json_extract(front, '$.\"" +
  key +
  "\"[0]'), json_extract(front, '$.\"" +
  key +
  "\"')) AS TEXT)";

/** A rank's text as a number, or null when it isn't one. */
const asRank = (x: string): string =>
  "(CASE WHEN " + numeric(x) + " THEN CAST(" + x + " AS REAL) END)";

/** An issue file's state, as written (the default schema's key). */
const FILE_STATE = front("state");
/** An issue file's rank as a number (the default schema's key), or null. */
const FILE_RANK = asRank(front("rank"));
/** A numbered issue's rank as a number, or null. */
const ISSUE_RANK = asRank("board_rank");

/** The indexes' definitions: the migrations hold this text (test/record-top.test.ts compares). */
const ISSUES_INDEX =
  "CREATE INDEX issues_board_top ON issues (" +
  ISSUE_RANK +
  ", number) WHERE state = 'open' AND is_pull = 0;";
const FILES_INDEX =
  "CREATE INDEX record_files_top ON record_files (" +
  FILE_STATE +
  ", " +
  FILE_RANK +
  ", path) WHERE kind = 'issue';";

/** A candidate from an index alone: its rank, and its path (an issue file's, or `#<number>`). */
interface Seen {
  readonly num: number;
  readonly path: string;
  readonly number: number | null;
}

interface FileRow {
  readonly path: string;
  readonly project: string;
  readonly title: string;
  readonly front: string;
  readonly state: string | null;
}

interface IssueRow {
  readonly number: number;
  readonly title: string;
  readonly state: string | null;
  readonly rank: string;
}

const depthOf = (project: string): number =>
  project === "" ? 0 : project.split("/").length;

function strings(v: unknown): string[] {
  return typeof v === "string"
    ? [v]
    : Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string")
      : [];
}

function frontOf(text: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Issue files in one state (`?`, or none) with a rank, lowest first, at most `?`: the index alone. */
const FILES_TOP = (none: boolean): string =>
  "SELECT " +
  FILE_RANK +
  " AS num, path FROM record_files WHERE kind = 'issue' AND " +
  FILE_STATE +
  (none ? " IS NULL" : " = ?") +
  " AND " +
  FILE_RANK +
  " IS NOT NULL ORDER BY " +
  FILE_RANK +
  ", path LIMIT ?";

/** Open numbered issues with a rank, lowest first, at most `?`: the index alone. */
const ISSUES_TOP =
  "SELECT " +
  ISSUE_RANK +
  " AS num, number FROM issues WHERE state = 'open' AND is_pull = 0 AND " +
  ISSUE_RANK +
  " IS NOT NULL ORDER BY " +
  ISSUE_RANK +
  ", number LIMIT ?";

function filesIn(sql: SqlStorage, state: string | null, limit: number): Seen[] {
  return sql
    .exec<{ num: number; path: string }>(
      FILES_TOP(state === null),
      ...(state === null ? [] : [state]),
      limit,
    )
    .toArray()
    .map((r) => ({ num: r.num, path: r.path, number: null }));
}

function issuesRanked(sql: SqlStorage, limit: number): Seen[] {
  return sql
    .exec<{ num: number; number: number }>(ISSUES_TOP, limit)
    .toArray()
    .map((r) => ({
      num: r.num,
      path: "#" + String(r.number),
      number: r.number,
    }));
}

const byRank = (a: Seen, b: Seen): number =>
  a.num !== b.num ? a.num - b.num : a.path < b.path ? -1 : 1;

/**
 * The top `limit` (≤ TOP_MAX) open ranked cards of the root board, and whether more follow. Reads:
 * the root's schema (a few rows); from the indexes alone, one seek for numbered issues and one for
 * each open state and for none, each at most `limit` + 1 entries; then the rows of the cards shown,
 * their numbers and assignees.
 */
function readTop(
  sql: SqlStorage,
  issuesFolder: string,
  limit: number,
): Record_.Top {
  const schema = RecordSchema.effectiveSchema(sql, "", issuesFolder);
  if (schema.state.key !== "state" || schema.rank !== "rank")
    return { indexed: false, cards: [], more: false };
  const n = Math.max(1, Math.min(TOP_MAX, limit));
  const closed = schema.state.closed;
  const aliases = RecordSchema.aliasesOf(schema.state);
  // The states a card is open in: the schema's own but the closed one, and GitHub's "open" where the
  // schema doesn't list it (the board's alias).
  const open = [
    ...new Set([
      ...schema.state.values.filter((v) => v !== closed),
      ...(aliases["open"] === undefined ? [] : ["open"]),
    ]),
  ];
  const seen = [
    ...[null, ...open].flatMap((state) => filesIn(sql, state, n + 1)),
    ...issuesRanked(sql, n + 1),
  ].sort(byRank);
  // The rows of the first n + 1 (a numbered issue in the closed column is passed over, as the board
  // has it, so one more is read for the answer's `more`).
  const cards = details(sql, seen.slice(0, n + 1), closed);
  return { indexed: true, cards: cards.slice(0, n), more: cards.length > n };
}

/** The cards' rows, numbers and assignees, in the order Home shows them: rank, depth, path. */
function details(
  sql: SqlStorage,
  seen: readonly Seen[],
  closed: string | null,
): Record_.TopCard[] {
  const files = seen.filter((s) => s.number === null).map((s) => s.path);
  const issues = seen.flatMap((s) => (s.number === null ? [] : [s.number]));
  const fileRows = new Map(
    files.length === 0
      ? []
      : sql
          .exec<FileRow & { number: number | null }>(
            "SELECT f.path, f.project, f.title, f.front, " +
              FILE_STATE +
              " AS state, n.number FROM record_files f LEFT JOIN issue_numbers n ON n.kind = 'file' AND n.path = f.path " +
              "WHERE f.path IN (SELECT value FROM json_each(?))",
            JSON.stringify(files),
          )
          .toArray()
          .map((r) => [r.path, r] as const),
  );
  const issueRows = new Map(
    issues.length === 0
      ? []
      : sql
          .exec<IssueRow>(
            "SELECT number, title, board_state AS state, board_rank AS rank FROM issues " +
              "WHERE number IN (SELECT value FROM json_each(?))",
            JSON.stringify(issues),
          )
          .toArray()
          .map((r) => [r.number, r] as const),
  );
  const who = new Map<number, number[]>();
  if (issues.length > 0)
    for (const r of sql
      .exec<{ number: number; account_id: number }>(
        "SELECT number, account_id FROM issue_assignees WHERE number IN (SELECT value FROM json_each(?)) ORDER BY number, account_id",
        JSON.stringify(issues),
      )
      .toArray())
      who.set(r.number, [...(who.get(r.number) ?? []), r.account_id]);
  const out: { num: number; depth: number; card: Record_.TopCard }[] = [];
  for (const s of seen) {
    if (s.number === null) {
      const r = fileRows.get(s.path);
      if (r === undefined) continue;
      const f = frontOf(r.front);
      out.push({
        num: s.num,
        depth: depthOf(r.project),
        card: {
          path: r.path,
          project: r.project,
          number: r.number,
          title: r.title,
          state: r.state,
          rank: strings(f["rank"])[0] ?? String(f["rank"] ?? ""),
          assignees: strings(f["assignees"]),
        },
      });
    } else {
      const r = issueRows.get(s.number);
      if (r === undefined || (closed !== null && r.state === closed)) continue;
      out.push({
        num: s.num,
        depth: 0,
        card: {
          path: s.path,
          project: "",
          number: r.number,
          title: r.title,
          state: r.state ?? "open",
          rank: r.rank,
          assignees: [],
          accounts: who.get(r.number) ?? [],
        },
      });
    }
  }
  return out
    .sort((a, b) =>
      a.num !== b.num
        ? a.num - b.num
        : a.depth !== b.depth
          ? a.depth - b.depth
          : a.card.path < b.card.path
            ? -1
            : 1,
    )
    .map((x) => x.card);
}

export {
  FILES_INDEX,
  FILES_TOP,
  ISSUES_TOP,
  FILE_RANK,
  FILE_STATE,
  ISSUES_INDEX,
  ISSUE_RANK,
  TOP_MAX,
  readTop,
};
