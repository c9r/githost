// The top of a repository's own order (GET /record/top): the open cards of its root board with the
// lowest ranks, as Home's "What comes first" shows them (apps/web lib/board-order.ts inRankOrder:
// ranked cards only, by rank, then project depth, then path). The board itself (record-board.ts)
// reads every card and sorts them, since its rank is compared as a number only when it looks like
// one. Here two expression indexes give the same order directly, so the read is a few seeks with a
// LIMIT whatever the number of issues (architect's bound for Home: ≤ 20 rows a repository):
//
// - numbered issues: issues_board_top, on (ISSUE_STATE, ISSUE_RANK, number) for open issues
//   (migration issues/0025). One seek a state that's open by the root's schema, so an open issue
//   moved to the closed column (Done, before anyone closes it) is never read.
// - issue files: record_files_top, on (FILE_STATE, FILE_RANK, path) for issue files (migration
//   record/0016). One seek a state that's open by the root's schema, and one for no state.
//
// The seeks are merged lazily, a row at a time from whichever holds the lowest rank, so a top of n
// reads n + 1 entries in all plus each seek's first: (n + 1) + 2 × (open states + 1) at most, then
// the shown cards' rows. A schema's first TOP_STATES open states are sought, which bounds it.
//
// Ties at the cut: each seek orders by (rank, path) and Home by (rank, depth, path), so where more
// than n + 1 cards share the rank at the cut, a shallower card with a later path can be left out
// for a deeper one. Ranks are written by hand or split between neighbors (board-order.ts), so that
// many equal ranks at the top is rare, and the board itself still shows every card.
//
// The expressions are the board's own (its NUMERIC test, its `key[0]`-or-`key` front matter read),
// written with the default schema's keys, `state` and `rank`: an expression index serves only the
// expression it was made on. A root schema naming other keys gets `indexed: false`, and the caller
// reads the whole board instead. A partial index serves only a query whose WHERE implies the
// index's, so each query writes the index's condition literally (test/record-top.test.ts holds the
// plans to it, and to no sort of their own).
//
// Left out, as the board's open columns would have them: a card in a state the root's schema doesn't
// list (the board's "outside" columns), and an issue file whose project's own schema names other
// states. Neither is in a top read by its index, and both are rare; the board shows them.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as RecordSchema from "./record-schema.ts";
import type * as Record_ from "./record.ts";

/** The most cards a top read answers. */
const TOP_MAX = 10;
/** The most open states a top read seeks, in the schema's order (the default has two). */
const TOP_STATES = 8;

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
/** A numbered issue's column: the one it was moved to, else GitHub's open (the board's alias). */
const ISSUE_STATE = "COALESCE(board_state, 'open')";
/** A numbered issue's rank as a number, or null. */
const ISSUE_RANK = asRank("board_rank");

/** The indexes' definitions: the migrations hold this text (test/record-top.test.ts compares). */
const ISSUES_INDEX =
  "CREATE INDEX issues_board_top ON issues (" +
  ISSUE_STATE +
  ", " +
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

type FileRow = {
  readonly path: string;
  readonly project: string;
  readonly title: string;
  readonly front: string;
  readonly state: string | null;
};

type IssueRow = {
  readonly number: number;
  readonly title: string;
  readonly state: string | null;
  readonly rank: string;
};

const depthOf = (project: string): number =>
  project === "" ? 0 : project.split("/").length;

function strings(v: unknown): string[] {
  return typeof v === "string"
    ? [v]
    : Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string")
      : [];
}

/** A rank as written: a string, the first of a list, or a number as text (the seek read it as one). */
function rankText(v: unknown): string {
  const first: unknown = Array.isArray(v) ? (v as unknown[])[0] : v;
  return typeof first === "string"
    ? first
    : typeof first === "number"
      ? String(first)
      : "";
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

/**
 * Where a seek starts: the lowest rank there is. Cards without a rank sort first in the index (NULL
 * before every number), and `IS NOT NULL` on an expression is only a filter, so a seek written with
 * it walked every unranked card in its state before the first ranked one (measured: about 135 rows
 * a state at 3,000 issues). A range from minus infinity (9e999 overflows to infinity in SQLite)
 * starts past them, and no NULL satisfies it.
 */
const FROM_LOWEST = "-9e999";

/** Issue files in one state (`?`, or none) with a rank, lowest first, at most `?`: the index alone. */
const FILES_TOP = (none: boolean): string =>
  "SELECT " +
  FILE_RANK +
  " AS num, path FROM record_files WHERE kind = 'issue' AND " +
  FILE_STATE +
  (none ? " IS NULL" : " = ?") +
  " AND " +
  FILE_RANK +
  " >= " +
  FROM_LOWEST +
  " ORDER BY " +
  FILE_RANK +
  ", path LIMIT ?";

/** Open numbered issues in one column (`?`) with a rank, lowest first, at most `?`: the index alone. */
const ISSUES_TOP =
  "SELECT " +
  ISSUE_RANK +
  " AS num, number FROM issues WHERE state = 'open' AND is_pull = 0 AND " +
  ISSUE_STATE +
  " = ? AND " +
  ISSUE_RANK +
  " >= " +
  FROM_LOWEST +
  " ORDER BY " +
  ISSUE_RANK +
  ", number LIMIT ?";

/** One seek, read a row at a time. */
type Seek = Iterator<Seen>;

function filesIn(sql: SqlStorage, state: string | null, limit: number): Seek {
  const cursor = sql.exec<{ num: number; path: string }>(
    FILES_TOP(state === null),
    ...(state === null ? [] : [state]),
    limit,
  );
  return (function* () {
    for (const r of cursor) yield { num: r.num, path: r.path, number: null };
  })();
}

function issuesIn(sql: SqlStorage, state: string, limit: number): Seek {
  const cursor = sql.exec<{ num: number; number: number }>(
    ISSUES_TOP,
    state,
    limit,
  );
  return (function* () {
    for (const r of cursor)
      yield { num: r.num, path: "#" + String(r.number), number: r.number };
  })();
}

const byRank = (a: Seen, b: Seen): number =>
  a.num !== b.num ? a.num - b.num : a.path < b.path ? -1 : 1;

/** The first `take` of the seeks together, lowest rank first, reading each only as far as needed. */
function merged(
  seeks: readonly Seek[],
  take: number,
): { readonly seen: Seen[]; readonly more: boolean } {
  const heads = seeks.map((it) => ({ it, head: it.next() }));
  const out: Seen[] = [];
  while (out.length < take) {
    let best: (typeof heads)[number] | undefined;
    for (const h of heads)
      if (
        h.head.done !== true &&
        (best === undefined ||
          best.head.done === true ||
          byRank(h.head.value, best.head.value) < 0)
      )
        best = h;
    if (best === undefined || best.head.done === true) break;
    out.push(best.head.value);
    best.head = best.it.next();
  }
  // Each seek's next entry is already read: whether any is left says whether more follow.
  return { seen: out, more: heads.some((h) => h.head.done !== true) };
}

/**
 * The top `limit` (≤ TOP_MAX) open ranked cards of the root board, and whether more follow. Reads:
 * the root's schema (a few rows); from the indexes alone, a seek for each open state (numbered
 * issues and files) and for files with none, merged lazily to `limit`; then the rows of the
 * cards shown, their numbers and assignees.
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
  // The states a card is open in: the schema's own but the closed one, at most TOP_STATES, and
  // GitHub's "open" where the schema doesn't list it (the board's alias, and a numbered issue's
  // column until it's moved).
  const listed = schema.state.values
    .filter((v) => v !== closed)
    .slice(0, TOP_STATES);
  const open = [
    ...new Set([...listed, ...(aliases["open"] === undefined ? [] : ["open"])]),
  ];
  const issueStates = [...new Set([...open, "open"])];
  const { seen, more } = merged(
    [
      ...[null, ...open].map((state) => filesIn(sql, state, n + 1)),
      ...issueStates.map((state) => issuesIn(sql, state, n + 1)),
    ],
    n,
  );
  return { indexed: true, cards: details(sql, seen), more };
}

/** `n` placeholders, for the shown cards' keys (at most TOP_MAX): bound as they are, no json_each rows. */
const marks = (n: number): string =>
  Array.from({ length: n }, () => "?").join(", ");

/** The cards' rows, numbers and assignees, in the order Home shows them: rank, depth, path. */
function details(sql: SqlStorage, seen: readonly Seen[]): Record_.TopCard[] {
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
              "WHERE f.path IN (" +
              marks(files.length) +
              ")",
            ...files,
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
              "WHERE number IN (" +
              marks(issues.length) +
              ")",
            ...issues,
          )
          .toArray()
          .map((r) => [r.number, r] as const),
  );
  const who = new Map<number, number[]>();
  if (issues.length > 0)
    for (const r of sql
      .exec<{ number: number; account_id: number }>(
        "SELECT number, account_id FROM issue_assignees WHERE number IN (" +
          marks(issues.length) +
          ") ORDER BY number, account_id",
        ...issues,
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
          rank: rankText(f["rank"]),
          assignees: strings(f["assignees"]),
        },
      });
    } else {
      const r = issueRows.get(s.number);
      if (r === undefined) continue;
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
  TOP_STATES,
  readTop,
};
