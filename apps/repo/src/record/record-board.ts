// The record's board and similar issues, read from the index (record_files) by the project's issue
// schema (record-schema.ts). Ported from the gateway's readBoard and similar issues, without what a
// board there also carried: assignees' activity and the last comment. A card in a project below
// with a schema of its own is placed by the page's schema, and carries its own for a move.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import * as ViewQuery from "@githost/lib/view-query";
import * as RecordSchema from "./record-schema.ts";
import * as RecordSql from "./record-sql.ts";
import * as Record_ from "./record.ts";

/** SQL: whether the text `x` is a plain decimal (a rank compared as a number). */
const NUMERIC = (x: string): string => {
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

/** A key a schema names is quoted into a JSON path; one that doesn't fit reads as its default. */
const KEY = /^[A-Za-z0-9_-]{1,64}$/;

const keyOr = (key: string, fallback: string): string =>
  KEY.test(key) ? key : fallback;

/** A key's JSON path (a key that has passed KEY). */
const pathOf = (key: string): string => '$."' + key + '"';

/** Above every path: the root's range end (U+10FFFF, the highest code point, sorts last in UTF-8). */
const PATH_END = "\u{10FFFF}";
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function strings(v: unknown): string[] {
  return typeof v === "string"
    ? [v]
    : Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string")
      : [];
}

/** Today in UTC, as YYYY-MM-DD. */
function today(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * A project's issue files: the paths under it, a range of record_files_kind_path (forced: SQLite
 * would otherwise plan off kind alone and walk every issue in the repository), at most BOARD_SCAN
 * of them by path. Parameters: the range's start and end, the project, its prefix's length and
 * the prefix, the limit.
 */
const BOARD_RANGE =
  "FROM record_files INDEXED BY record_files_kind_path WHERE kind = 'issue' AND path >= ? AND path < ? " +
  "AND (project = ? OR substr(project, 1, ?) = ?)";

/** The most numbered issues a board reads: the open ones first, newest first, then the closed. */
const NUMBERED_SCAN = Record_.BOARD_SCAN;
/** The most cards a board reads: its issue files and its numbered issues. */
const ITEMS_SCAN = Record_.BOARD_SCAN + 2 * NUMBERED_SCAN;

/**
 * Numbered issues in one state as board items, newest first down issues_state, at most
 * NUMBERED_SCAN: BOARD_ITEMS' second and third parts. One parameter, the project (the root's only).
 */
function numberedArm(state: "open" | "closed"): string {
  return (
    "SELECT * FROM (SELECT '#' || i.number, '', i.title, " +
    "json_object('labels', json((SELECT json_group_array(l.name) FROM issue_labels il JOIN labels l ON l.label_id = il.label_id AND l.deleted_at IS NULL WHERE il.number = i.number))), " +
    "i.updated_at, i.created_at, NULL, 0, NULL, NULL, i.number, " +
    (state === "closed" ? "'closed'" : "COALESCE(i.board_state, 'open')") +
    ", i.board_rank, " +
    "(SELECT json_group_array(a.account_id) FROM issue_assignees a WHERE a.number = i.number) " +
    "FROM issues i INDEXED BY issues_state WHERE i.state = '" +
    state +
    "' AND ? = '' AND i.is_pull = 0 ORDER BY i.number DESC LIMIT " +
    String(NUMBERED_SCAN) +
    ")"
  );
}

/**
 * A board's items: its issue files (BOARD_RANGE, the first BOARD_SCAN by path) and, on the root
 * board, the repository's numbered issues as cards beside them (projects-ux, agreed with
 * product-head 2026-12-16), so someone whose work is in ordinary issues sees it on the board. A
 * numbered issue's path is `#<number>`, which no issue file's is; its project is the root; its
 * front matter holds its labels; `state0` and `rank0` are its place, kept on the issue (an open one
 * with none is `open`, a closed one `closed`: the schema's aliases put them in the first open
 * column and the closed one); `who0`, its assignees' account ids, which the route names. Parameters:
 * BOARD_RANGE's five, then the project twice (null: issue files alone, as the list layout reads).
 * Pull requests aren't cards.
 */
const BOARD_ITEMS =
  "FROM (SELECT * FROM (SELECT path, project, title, front, changed_at, added_at, branch, diverged, parent, parent_written, " +
  "NULL AS num0, NULL AS state0, NULL AS rank0, NULL AS who0 " +
  BOARD_RANGE +
  " ORDER BY path LIMIT " +
  String(Record_.BOARD_SCAN) +
  ") UNION ALL " +
  numberedArm("open") +
  " UNION ALL " +
  numberedArm("closed") +
  ")";

/** The board's cards with their state, rank and due read from front matter by the schema's keys. */
const BOARD_WITH =
  "WITH b AS (" +
  "SELECT f.path, f.project, COALESCE(n.number, f.num0) AS number, f.title, f.front, f.changed_at, f.added_at, f.branch, f.diverged, f.who0, " +
  "COALESCE(f.state0, CAST(COALESCE(json_extract(f.front, ? || '[0]'), json_extract(f.front, ?)) AS TEXT)) AS raw, " +
  "COALESCE(f.rank0, CAST(COALESCE(json_extract(f.front, ? || '[0]'), json_extract(f.front, ?)) AS TEXT)) AS rnk, " +
  "CAST(COALESCE(json_extract(f.front, ? || '[0]'), json_extract(f.front, ?)) AS TEXT) AS due " +
  "FROM (SELECT * " +
  BOARD_ITEMS +
  " ORDER BY path LIMIT ?) f " +
  "LEFT JOIN issue_numbers n ON n.kind = 'file' AND n.path = f.path" +
  "), c AS (" +
  "SELECT *, CASE WHEN raw IN (SELECT value FROM json_each(?)) THEN raw " +
  // GitHub's open and closed, where the schema doesn't list them (RecordSchema.aliasesOf).
  "ELSE (SELECT value FROM json_each(?) WHERE key = lower(raw)) END AS col, " +
  "CASE WHEN rnk IS NOT NULL AND " +
  NUMERIC("rnk") +
  " THEN CAST(rnk AS REAL) END AS num FROM b " +
  "WHERE ? IS NULL OR (due GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND due <= ?)" +
  ")";

/** States in use that the schema doesn't list, most used first. */
const BOARD_OUTSIDE =
  BOARD_WITH +
  " SELECT raw AS value, COUNT(*) AS count FROM c WHERE col IS NULL AND raw IS NOT NULL AND raw <> '' " +
  "GROUP BY raw ORDER BY count DESC, raw LIMIT ?";

/**
 * The first cards of each column: those with a rank by it as a number, then path; then the rest,
 * newest added first, so a card someone just made is near the top, never past the page.
 */
const BOARD_CARDS =
  BOARD_WITH +
  ", p AS (" +
  "SELECT *, COALESCE(col, CASE WHEN raw IN (SELECT value FROM json_each(?)) THEN raw END) AS place FROM c" +
  "), n AS (" +
  "SELECT *, ROW_NUMBER() OVER (PARTITION BY place ORDER BY num IS NULL, num, " +
  "CASE WHEN num IS NULL THEN added_at END DESC, path) AS rn, " +
  "COUNT(*) OVER (PARTITION BY place) AS total FROM p" +
  ") SELECT path, project, number, title, front, changed_at, branch, diverged, who0, raw, place, rnk, due, total " +
  "FROM n WHERE rn > ? AND rn <= ? AND (? = 0 OR place IS ?) ORDER BY rn";

/** What a sum counts as a number: a plain decimal (`-?digits[.digits]`). boardSums keeps the same rule. */
const DECIMAL = /^-?\d+(\.\d+)?$/;

/**
 * A front-matter value as a number for a column's sums: a number, or text that's a plain decimal.
 * A list, a boolean or anything else counts as nothing, here and in boardSums alike.
 */
function numberOf(v: unknown): number | null {
  const t =
    typeof v === "number" && Number.isFinite(v)
      ? String(v)
      : typeof v === "string"
        ? v
        : "";
  return DECIMAL.test(t) ? Number(t) : null;
}

/**
 * Each column's sums of `n` number fields (1 to SUMS_MAX): BOARD_WITH's parameters, the listed and
 * outside states, then each field's JSON path twice. Only a scalar counts, by numberOf's rule: a
 * value that isn't a plain decimal, a list or a boolean counts as nothing.
 */
function boardSums(n: number): string {
  const values = Array.from(
    { length: n },
    (_, i) =>
      "CASE WHEN json_type(front, ?) IN ('integer', 'real', 'text') THEN CAST(json_extract(front, ?) AS TEXT) END AS v" +
      String(i),
  ).join(", ");
  const sums = Array.from(
    { length: n },
    (_, i) =>
      "SUM(CASE WHEN v" +
      String(i) +
      " IS NOT NULL AND " +
      NUMERIC("v" + String(i)) +
      " THEN CAST(v" +
      String(i) +
      " AS REAL) END) AS s" +
      String(i),
  ).join(", ");
  return (
    BOARD_WITH +
    ", p AS (" +
    "SELECT *, COALESCE(col, CASE WHEN raw IN (SELECT value FROM json_each(?)) THEN raw END) AS place FROM c" +
    "), v AS (SELECT place, " +
    values +
    " FROM p) SELECT place, " +
    sums +
    " FROM v GROUP BY place"
  );
}

/** Every card the board reads (a view's query filters them here, not in SQL): BOARD_ITEMS'. */
const BOARD_ALL =
  "SELECT f.path, f.project, COALESCE(n.number, f.num0) AS number, f.title, f.front, f.changed_at, f.added_at, f.branch, f.diverged, " +
  "f.parent, f.parent_written, f.state0, f.rank0, f.who0 FROM (SELECT * " +
  BOARD_ITEMS +
  " ORDER BY path LIMIT ?) f " +
  "LEFT JOIN issue_numbers n ON n.kind = 'file' AND n.path = f.path";

/** Whether the project has more issue files than the board reads (count to BOARD_SCAN + 1). */
const BOARD_COUNT =
  "SELECT COUNT(*) AS n FROM (SELECT 1 " + BOARD_RANGE + " LIMIT ?)";

type CardRow = {
  readonly path: string;
  readonly project: string;
  readonly number: number | null;
  readonly title: string;
  readonly front: string;
  readonly changed_at: number | null;
  readonly branch: string | null;
  readonly diverged: number;
  /** A numbered issue's assignees' account ids, as JSON; null for an issue file. */
  readonly who0: string | null;
  readonly raw: string | null;
  readonly place: string | null;
  readonly rnk: string | null;
  readonly due: string | null;
  readonly total: number;
};

/** The issue folder a repository without `.githost/` reads its default schema by (record-ops' too). */
const DEFAULT_ISSUES = "issues";

/** A numbered issue's assignees' account ids, from BOARD_ITEMS' `who0`. */
function accountsOf(json: string): number[] {
  const v: unknown = JSON.parse(json);
  return Array.isArray(v)
    ? v.filter((x): x is number => typeof x === "number")
    : [];
}

/**
 * A view's written query (view-query), whom `@me` is (the viewer's login), and the accounts of the
 * names its `assignee:` terms say, by id: a numbered issue's assignees are accounts, matched by the
 * names the query wrote for them (an id the query doesn't name is `#<id>`, so `has:assignee` holds).
 */
interface View {
  readonly q: string;
  readonly me: string | undefined;
  readonly accounts?: ReadonlyMap<number, string>;
}

/**
 * A card's front matter as a view's query reads it. A numbered issue's place and assignees are kept
 * on the issue, not in front matter: its column and rank under the schema's keys, and its assignees
 * by the names the query wrote for their accounts (`#<id>` for one it didn't name).
 */
function placedFront(
  r: {
    readonly front: string;
    readonly state0: string | null;
    readonly rank0: string | null;
    readonly who0: string | null;
  },
  keys: { readonly column: string; readonly order: string },
  accounts: ReadonlyMap<number, string>,
): Record<string, unknown> {
  return {
    ...frontJson(r.front),
    ...(r.state0 === null ? {} : { [keys.column]: r.state0 }),
    ...(r.rank0 === null ? {} : { [keys.order]: r.rank0 }),
    ...(r.who0 === null
      ? {}
      : {
          assignees: accountsOf(r.who0).map(
            (id) => accounts.get(id) ?? "#" + String(id),
          ),
        }),
  };
}

/** Why the viewer can't move the card at a path on a branch (null: the default one), as a sentence; null when they may. */
type Writes = (path: string, branch: string | null) => string | null;

/** Whether the page offers to move a card, and why not where the viewer writes here but not to it. */
function moves(
  writes: Writes | null,
  card: { readonly path: string; readonly branch: string | null },
): { readonly movable: boolean; readonly held: string | null } {
  const held = writes === null ? null : writes(card.path, card.branch);
  return { movable: writes !== null && held === null, held };
}

/**
 * A project's board: three bounded queries (the unlisted states, the cards a column shows, and the
 * columns' sums when the schema has number fields) and one for the shown cards' comment counts. `project` must be a project ("" the root); `due`, YYYY-MM-DD.
 */
function readBoard(
  sql: SqlStorage,
  project: string,
  due: string | null,
  issuesFolder: string | null,
  now: number,
  view: View | null = null,
  /** Null when the viewer moves no card here. */
  writes: Writes | null = null,
  /** Whether the viewer may push a path on the default branch, where a board's columns are written. */
  pushes: ((path: string) => boolean) | null = null,
  /** One column's cards from an offset, instead of every column's first page. */
  page: Page | null = null,
): Record_.Board {
  const pending = RecordSql.metaGet(sql, "issues_cursor") !== undefined;
  const builtFrom = RecordSql.metaGet(sql, "issues_from") ?? null;
  // Without a `.githost/` folder the repository keeps no issue files, and its board is its numbered
  // issues on the default schema's columns: a fresh repository's board is never an empty page.
  const folder = issuesFolder ?? DEFAULT_ISSUES;
  const schema = RecordSchema.effectiveSchema(sql, project, folder);
  const column = keyOr(schema.state.key, "state");
  const order = keyOr(schema.rank, "rank");
  const dueKey = keyOr(schema.due, "due");
  const startKey = keyOr(schema.start, "start");
  const sumKeys = schema.sums.filter((k) => KEY.test(k));
  const listed = schema.state.values;
  const aliases = RecordSchema.aliasesOf(schema.state);
  const under = project === "" ? "" : project + "/";
  const args = [
    pathOf(column),
    pathOf(column),
    pathOf(order),
    pathOf(order),
    pathOf(dueKey),
    pathOf(dueKey),
    under,
    project === "" ? PATH_END : project + "0",
    project,
    under.length,
    under,
    project,
    project,
    ITEMS_SCAN,
    JSON.stringify(listed),
    JSON.stringify(aliases),
    due,
    due,
  ];
  // Whether the project has more issues than the board reads.
  const truncated =
    sql
      .exec<{ n: number }>(
        BOARD_COUNT,
        under,
        project === "" ? PATH_END : project + "0",
        project,
        under.length,
        under,
        Record_.BOARD_SCAN + 1,
      )
      .one().n > Record_.BOARD_SCAN;
  const gathered =
    view === null || view.q.trim() === ""
      ? gatherSql(sql, args, sumKeys, page)
      : gatherQueried(sql, args.slice(6, 14), {
          column,
          order,
          dueKey,
          startKey,
          parentKey: schema.parent,
          closed: schema.state.closed,
          aliases,
          listed,
          sumKeys,
          due,
          q: view.q,
          me: view.me,
          accounts: view.accounts ?? new Map(),
          today: today(now),
          page,
        });
  const { outsideRows, rows, sums } = gathered;
  // States projects below list in schemas of their own: the board's too, not unlisted (old main's).
  const below = RecordSchema.statesBelow(
    sql,
    project,
    schema.state.key,
    listed,
  );
  const shownOutside = outsideRows.slice(0, Record_.OUTSIDE_COLUMNS);
  const outside = shownOutside.filter((o) => !below.includes(o.value));
  const zero = Object.fromEntries(sumKeys.map((k) => [k, 0]));
  const look = (v: string | null) => {
    const l = v === null ? undefined : schema.looks.get(v);
    return {
      color: l?.color ?? null,
      description: l?.description ?? null,
      limit: l?.limit ?? null,
      sums: sums.get(v) ?? zero,
    };
  };
  const talk = new Map(
    sql
      .exec<{ issue: string; n: number }>(
        "SELECT issue, COUNT(*) AS n FROM record_files WHERE kind = 'comment' AND issue IN (SELECT value FROM json_each(?)) GROUP BY issue",
        JSON.stringify(rows.map((r) => r.path)),
      )
      .toArray()
      .map((r) => [r.issue, r.n]),
  );
  const byValue = new Map<
    string | null,
    Omit<Record_.Column, "count" | "cards"> & {
      count: number;
      cards: Record_.Card[];
    }
  >();
  const col = (v: string | null) => {
    let c = byValue.get(v);
    if (c === undefined) {
      c = {
        value: v,
        count: 0,
        cards: [],
        unlisted: v !== null && !listed.includes(v) && !below.includes(v),
        ...look(v),
      };
      byValue.set(v, c);
    }
    return c;
  };
  const day = today(now);
  const family = familyOf(
    sql,
    project,
    folder,
    schema,
    [...args.slice(6, 11), Record_.BOARD_SCAN],
    rows,
    day,
  );
  for (const r of rows) {
    const front = frontJson(r.front);
    const c = col(r.place);
    c.count = r.total;
    const d = r.due !== null && DATE.test(r.due) ? r.due : null;
    const st = strings(front[startKey])[0] ?? null;
    c.cards.push({
      path: r.path,
      project: r.project,
      number: r.number,
      title: r.title,
      column: r.place,
      state: r.raw,
      rank: r.rnk,
      assignees: strings(front["assignees"]),
      labels: strings(front["labels"]),
      changedAt: r.changed_at,
      branch: r.branch,
      diverged: r.diverged !== 0,
      comments: talk.get(r.path) ?? 0,
      due: d,
      pastDue:
        d !== null &&
        d < day &&
        (schema.state.closed === null || r.place !== schema.state.closed),
      start: st !== null && DATE.test(st) ? st : null,
      fields: Object.fromEntries(
        sumKeys.flatMap((k) => {
          const n = numberOf(front[k]);
          return n === null ? [] : [[k, n]];
        }),
      ),
      ...family(r.path, r.project),
      ...(r.who0 === null
        ? moves(writes, r)
        : // A numbered issue: on no branch, so whoever moves cards here moves it (triage, PATCH /record/cards).
          {
            movable: writes !== null,
            held: null,
            accounts: accountsOf(r.who0),
          }),
    });
  }
  const columns: Record_.Column[] = [];
  const none = byValue.get(null);
  if (none !== undefined) columns.push(none);
  // States only projects below have, while they hold cards, in their schemas' order; then states no
  // schema here lists, most used first. Before the closed column, so what's still open reads before
  // what's done.
  const extra = [
    ...new Set([...below, ...shownOutside.map((o) => o.value)]),
  ].flatMap((v) => {
    const c = byValue.get(v);
    return c === undefined ? [] : [c];
  });
  const closedAt =
    schema.state.closed === null ? -1 : listed.indexOf(schema.state.closed);
  listed.forEach((v, i) => {
    if (i === closedAt) columns.push(...extra);
    columns.push(
      byValue.get(v) ?? {
        value: v,
        count: 0,
        cards: [],
        unlisted: false,
        ...look(v),
      },
    );
  });
  if (closedAt < 0) columns.push(...extra);
  return {
    project,
    schema: {
      source: schema.source,
      warnings: schema.warnings,
      column,
      order,
      due: dueKey,
      start: startKey,
      sums: sumKeys,
      states: listed,
      closed: schema.state.closed,
    },
    due,
    pending,
    builtFrom,
    columns,
    outside,
    outsideMore: outsideRows.length > Record_.OUTSIDE_COLUMNS,
    truncated,
    query: gathered.query,
    description: descriptionOf(sql, project),
    columnsEditable:
      issuesFolder !== null &&
      pushes?.(RecordSchema.columnsFile(project, issuesFolder, schema)) ===
        true,
  };
}

/** A board's issue files with what their family reads: parent as written, closed, due. */
const BOARD_FAMILY =
  "SELECT path, project, title, front, changed_at, parent, parent_written " +
  BOARD_RANGE +
  " ORDER BY path LIMIT ?";

/**
 * Each shown card's parent, children and own schema, from one more read of the board's range (at
 * most BOARD_SCAN rows, each read by its own project's schema, one schema read a project) and one
 * for parents outside it. `range`: BOARD_RANGE's parameters and the limit.
 */
function familyOf(
  sql: SqlStorage,
  page: string,
  issuesFolder: string,
  pageSchema: RecordSchema.IssueSchema,
  range: readonly SqlStorageValue[],
  shown: readonly { readonly path: string; readonly project: string }[],
  day: string,
): (
  path: string,
  project: string,
) => Pick<Record_.Card, "parent" | "children" | "schema"> {
  const schemas = new Map<string, RecordSchema.IssueSchema>([
    [page, pageSchema],
  ]);
  const schemaOf = (p: string): RecordSchema.IssueSchema => {
    let s = schemas.get(p);
    if (s === undefined) {
      s = RecordSchema.effectiveSchema(sql, p, issuesFolder);
      schemas.set(p, s);
    }
    return s;
  };
  const keysOf = (s: RecordSchema.IssueSchema): ItemKeys => ({
    column: keyOr(s.state.key, "state"),
    order: keyOr(s.rank, "rank"),
    dueKey: keyOr(s.due, "due"),
    startKey: keyOr(s.start, "start"),
    parentKey: keyOr(s.parent, "parent"),
    closed: s.state.closed,
    aliases: RecordSchema.aliasesOf(s.state),
  });
  const titles = new Map<string, string>();
  const parents = new Map<string, string>();
  const written = new Map<string, string>();
  const children = new Map<
    string,
    { total: number; closed: number; late: number }
  >();
  for (const r of sql
    .exec<{
      path: string;
      project: string;
      title: string;
      front: string;
      changed_at: number | null;
      parent: string | null;
      parent_written: string | null;
    }>(BOARD_FAMILY, ...range)
    .toArray()) {
    titles.set(r.path, r.title);
    const item = itemOf(r, frontJson(r.front), keysOf(schemaOf(r.project)));
    // The parent in use, as the index settled it (the link, else the path from the top).
    const parent = r.parent;
    if (parent === null) continue;
    parents.set(r.path, parent);
    if (r.parent_written !== null) written.set(r.path, r.parent_written);
    const c = children.get(parent) ?? { total: 0, closed: 0, late: 0 };
    c.total++;
    if (item.closed) c.closed++;
    else if (item.due !== null && item.due < day) c.late++;
    children.set(parent, c);
  }
  // Parents outside the range read: their titles in one more read, bounded by the cards shown.
  const outside = [
    ...new Set(
      shown.flatMap((r) => {
        const p = parents.get(r.path);
        return p !== undefined && !titles.has(p) ? [p] : [];
      }),
    ),
  ];
  if (outside.length > 0)
    for (const row of sql
      .exec<{ path: string; title: string }>(
        "SELECT path, title FROM record_files WHERE kind = 'issue' AND path IN (SELECT value FROM json_each(?))",
        JSON.stringify(outside),
      )
      .toArray())
      titles.set(row.path, row.title);
  return (path, project) => {
    const parent = parents.get(path) ?? null;
    const own = schemaOf(project);
    const k = keysOf(own);
    return {
      parent:
        parent === null
          ? null
          : titles.has(parent)
            ? { path: parent, title: titles.get(parent) ?? null }
            : // In neither place: the value as written, never joined onto the file's folder.
              { path: written.get(path) ?? parent, title: null },
      children: children.get(path) ?? null,
      schema:
        own.source === pageSchema.source
          ? null
          : {
              project,
              column: k.column,
              order: k.order,
              due: k.dueKey,
              states: own.state.values,
            },
    };
  };
}

/** The project's own issue folder's README: the shallowest the index holds for it. One indexed read. */
function descriptionOf(
  sql: SqlStorage,
  project: string,
): Record_.Description | null {
  const r = sql
    .exec<{
      path: string;
      body: string | null;
      body_truncated: number;
      branch: string | null;
    }>(
      "SELECT path, body, body_truncated, branch FROM record_files WHERE kind = 'issue_readme' AND project = ? ORDER BY length(path), path LIMIT 1",
      project,
    )
    .toArray()[0];
  if (r === undefined) return null;
  return {
    path: r.path,
    markdown: r.body ?? "",
    truncated: r.body_truncated !== 0,
    branch: r.branch,
  };
}

/** What a board shows, gathered: the unlisted states, the cards each column shows, the sums. */
interface Gathered {
  readonly outsideRows: readonly { value: string; count: number }[];
  readonly rows: readonly CardRow[];
  readonly sums: ReadonlyMap<string | null, Record<string, number>>;
  readonly query: Record_.BoardQuery | null;
}

/** Without a query: in SQL, three bounded queries over the board's range. */
/**
 * One column's cards from `offset`, PAGE_CARDS of them (an agent reading a column past its first
 * page); the board's whole first page without one.
 */
type Page = { readonly column: string | null; readonly offset: number };

/** BOARD_CARDS' last four: the rows after `offset`, `n` of them, in `page.column` when `only`. */
function pageArgs(page: Page, n: number, only: boolean): SqlStorageValue[] {
  return [page.offset, page.offset + n, only ? 1 : 0, page.column];
}

function gatherSql(
  sql: SqlStorage,
  args: readonly SqlStorageValue[],
  sumKeys: readonly string[],
  page: Page | null,
): Gathered {
  // States in use that the schema doesn't list, most used first: columns of their own.
  const outsideRows = sql
    .exec<{ value: string; count: number }>(
      BOARD_OUTSIDE,
      ...args,
      Record_.OUTSIDE_COLUMNS + 1,
    )
    .toArray();
  const outside = outsideRows.slice(0, Record_.OUTSIDE_COLUMNS);
  const rows = sql
    .exec<CardRow & Record<string, SqlStorageValue>>(
      BOARD_CARDS,
      ...args,
      JSON.stringify(outside.map((o) => o.value)),
      ...pageArgs(
        page ?? { column: null, offset: 0 },
        Record_.PAGE_CARDS,
        page !== null,
      ),
    )
    .toArray();
  // Each column's sums, over every card the board read in it.
  const sums = new Map<string | null, Record<string, number>>();
  if (sumKeys.length > 0)
    for (const r of sql
      .exec(
        boardSums(sumKeys.length),
        ...args,
        JSON.stringify(outside.map((o) => o.value)),
        ...sumKeys.flatMap((k) => [pathOf(k), pathOf(k)]),
      )
      .toArray()) {
      const place = r["place"];
      sums.set(
        typeof place === "string" ? place : null,
        Object.fromEntries(
          sumKeys.map((k, i) => {
            const v = r["s" + String(i)];
            return [k, typeof v === "number" ? v : 0];
          }),
        ),
      );
    }
  return { outsideRows, rows, sums, query: null };
}

/** Front-matter keys view-query reads from an item's own properties, not its fields. */
const BUILT_IN = new Set([
  "state",
  "due",
  "start",
  "parent",
  "assignees",
  "labels",
  "title",
  "project",
  "updated",
]);

/**
 * A `parent:` value resolved like a Markdown link from the issue file at `from`: relative to its
 * folder, a leading `/` from the repository's root, `.` and `..` followed, a `#fragment` dropped.
 * Null when it leaves the repository or names no Markdown file.
 */
function resolveParent(from: string, value: string): string | null {
  const v = value.trim().replace(/#.*$/, "");
  if (v === "" || /^[a-z][a-z0-9+.-]*:/i.test(v)) return null;
  const out = v.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const seg of v.replace(/^\/+/, "").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(seg);
  }
  const path = out.join("/");
  return path.endsWith(".md") ? path : null;
}

/**
 * A stored front matter (JSON the record wrote) as an object of unknown values: what the board reads
 * by key, numbers included (a sum counts a typed one). Anything but an object reads as empty.
 */
function frontJson(json: string): Readonly<Record<string, unknown>> {
  const v: unknown = JSON.parse(json);
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v))
    : {};
}

/**
 * A `parent:` value and where it may be (collab-lead, 2026-12-15): the value as written, trimmed;
 * the link from the file (resolveParent) and, unless it starts at the top with `/`, the same path
 * from the top. `parent` is the link's, else the top's; `rel` and `top` are both kept only when
 * they differ, for RecordSql.settleParents (and pickParent) to choose between. Null without a value.
 */
interface NamedParent {
  readonly written: string;
  readonly parent: string | null;
  readonly rel: string | null;
  readonly top: string | null;
}

function parentNamed(from: string, value: string): NamedParent | null {
  const written = value.trim();
  if (written === "") return null;
  const rel = resolveParent(from, written);
  const top = written.startsWith("/") ? null : resolveParent("", "/" + written);
  const two = rel !== null && top !== null && rel !== top;
  return {
    written,
    parent: rel ?? top,
    rel: two ? rel : null,
    top: two ? top : null,
  };
}

/** The parent in use, as settleParents chooses it: the link where an issue is, else the top's, else the link. */
function pickParent(
  n: NamedParent,
  isIssue: (path: string) => boolean,
): string | null {
  if (n.rel === null || n.top === null) return n.parent;
  return isIssue(n.rel) ? n.rel : isIssue(n.top) ? n.top : n.rel;
}

/** A front-matter value's first string, as the board reads a key. */
const first = (v: unknown): string | null => strings(v)[0] ?? null;

/** The keys an issue file is read by: its schema's, each passed through keyOr. */
interface ItemKeys {
  readonly column: string;
  readonly order: string;
  readonly dueKey: string;
  readonly startKey: string;
  readonly parentKey: string;
  readonly closed: string | null;
  /** GitHub's open and closed where the schema doesn't list them (RecordSchema.aliasesOf). */
  readonly aliases: Readonly<Record<string, string>>;
}

/** An issue file as a view's query sees it (view-query's Item): its parent as written, untitled. */
function itemOf(
  r: {
    readonly path: string;
    readonly project: string;
    readonly title: string;
    readonly changed_at: number | null;
  },
  front: Readonly<Record<string, unknown>>,
  o: ItemKeys,
): ViewQuery.Item {
  // Every key but those view-query reads by name: a schema's own rank, state, due, start or
  // parent key (`rank:<2`, `stage:doing`, `deadline:<@today`) is matched as a field too.
  const fields: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(front)) {
    if (BUILT_IN.has(k)) continue;
    if (typeof v === "string") fields[k] = v;
    else if (Array.isArray(v)) fields[k] = strings(v);
  }
  const raw = first(front[o.column]);
  const due = first(front[o.dueKey]);
  const start = first(front[o.startKey]);
  const parent = first(front[o.parentKey]);
  return {
    title: r.title,
    path: r.path,
    project: r.project,
    state: raw,
    closed:
      o.closed !== null &&
      raw !== null &&
      (raw === o.closed || o.aliases[raw.toLowerCase()] === o.closed),
    assignees: strings(front["assignees"]),
    labels: strings(front["labels"]),
    parent: parent === null ? null : { path: parent, title: null },
    due: due !== null && DATE.test(due) ? due : null,
    start: start !== null && DATE.test(start) ? start : null,
    updated:
      r.changed_at === null
        ? null
        : new Date(r.changed_at).toISOString().slice(0, 10),
    fields,
  };
}

/**
 * With a view's query: the board's range read once (at most BOARD_SCAN rows), filtered by the
 * query's matcher, then grouped, ordered, paged and summed here as the SQL path does it.
 */
function gatherQueried(
  sql: SqlStorage,
  range: readonly SqlStorageValue[],
  o: {
    readonly column: string;
    readonly order: string;
    readonly dueKey: string;
    readonly startKey: string;
    readonly parentKey: string;
    readonly closed: string | null;
    readonly aliases: Readonly<Record<string, string>>;
    readonly listed: readonly string[];
    readonly sumKeys: readonly string[];
    readonly due: string | null;
    readonly q: string;
    readonly me: string | undefined;
    readonly accounts: ReadonlyMap<number, string>;
    readonly today: string;
    readonly page: Page | null;
  },
): Gathered {
  const all = sql
    .exec<{
      path: string;
      project: string;
      number: number | null;
      title: string;
      front: string;
      changed_at: number | null;
      added_at: number | null;
      branch: string | null;
      diverged: number;
      state0: string | null;
      rank0: string | null;
      who0: string | null;
    }>(BOARD_ALL, ...range)
    .toArray();
  const { query, test } = ViewQuery.matcher(o.q, {
    me: o.me,
    today: o.today,
  });
  const keys = new Set<string>();
  const kept = all.flatMap((r) => {
    const front = placedFront(r, o, o.accounts);
    for (const k of Object.keys(front)) keys.add(k);
    const item = itemOf(r, front, o);
    const raw = item.state;
    const due = first(front[o.dueKey]);
    if (!test(item)) return [];
    if (o.due !== null && (item.due === null || item.due > o.due)) return [];
    const rnk = first(front[o.order]);
    return [
      {
        r,
        front,
        raw,
        rnk,
        num: rnk !== null && DECIMAL.test(rnk) ? Number(rnk) : null,
        due,
      },
    ];
  });
  // States in use that the schema doesn't list, most used first, then by name.
  const unlisted = new Map<string, number>();
  for (const k of kept)
    if (
      k.raw !== null &&
      k.raw !== "" &&
      RecordSchema.columnOf(k.raw, o.listed, o.aliases) === null
    )
      unlisted.set(k.raw, (unlisted.get(k.raw) ?? 0) + 1);
  const outsideRows = [...unlisted]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) =>
      b.count !== a.count
        ? b.count - a.count
        : a.value < b.value
          ? -1
          : a.value > b.value
            ? 1
            : 0,
    )
    .slice(0, Record_.OUTSIDE_COLUMNS + 1);
  const shownOutside = new Set(
    outsideRows.slice(0, Record_.OUTSIDE_COLUMNS).map((x) => x.value),
  );
  const places = new Map<string | null, typeof kept>();
  for (const k of kept) {
    const place =
      RecordSchema.columnOf(k.raw, o.listed, o.aliases) ??
      (k.raw !== null && shownOutside.has(k.raw) ? k.raw : null);
    const list = places.get(place) ?? [];
    list.push(k);
    places.set(place, list);
  }
  const rows: CardRow[] = [];
  const sums = new Map<string | null, Record<string, number>>();
  for (const [place, list] of places) {
    // As BOARD_CARDS orders them: ranked by number, then the rest newest added first.
    list.sort((a, b) =>
      a.num === null
        ? b.num === null
          ? (a.r.added_at ?? null) !== (b.r.added_at ?? null)
            ? (b.r.added_at ?? -Infinity) - (a.r.added_at ?? -Infinity)
            : a.r.path < b.r.path
              ? -1
              : 1
          : 1
        : b.num === null
          ? -1
          : a.num !== b.num
            ? a.num - b.num
            : a.r.path < b.r.path
              ? -1
              : 1,
    );
    if (o.page !== null && place !== o.page.column) continue;
    const from = o.page?.offset ?? 0;
    for (const k of list.slice(from, from + Record_.PAGE_CARDS))
      rows.push({
        path: k.r.path,
        project: k.r.project,
        number: k.r.number,
        title: k.r.title,
        front: k.r.front,
        changed_at: k.r.changed_at,
        branch: k.r.branch,
        diverged: k.r.diverged,
        who0: k.r.who0,
        raw: k.raw,
        place,
        rnk: k.rnk,
        due: k.due,
        total: list.length,
      });
    if (o.sumKeys.length > 0)
      sums.set(
        place,
        Object.fromEntries(
          o.sumKeys.map((key) => [
            key,
            list.reduce((t, k) => t + (numberOf(k.front[key]) ?? 0), 0),
          ]),
        ),
      );
  }
  return {
    outsideRows,
    rows,
    sums,
    query: {
      text: query.text,
      errors: query.errors.map((e) => ({
        start: e.start,
        end: e.end,
        token: e.token,
        message: e.message,
      })),
      strange: ViewQuery.strangeKeys(query, [...keys]).map((x) => ({
        key: x.key,
        suggest: x.suggest ?? null,
      })),
      matched: kept.length,
      read: all.length,
    },
  };
}

/** A title's words, folded: lowercase letters and digits, words of three or more. */
function wordsOf(title: string): Set<string> {
  return new Set(
    title
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 3),
  );
}

/**
 * Open issue files whose titles are like `title`: at least two shared words, or every word of the
 * shorter title. Reads the SIMILAR_SCAN issues changed last (by record_files_changed), at most
 * SIMILAR_MAX found.
 */
function similar(
  sql: SqlStorage,
  title: string,
  state: { readonly key: string; readonly closed: string | null },
): RecordSql.ListedRow[] {
  const want = wordsOf(title);
  if (want.size === 0) return [];
  const rows = RecordSql.selectRecentIssues(sql, Record_.SIMILAR_SCAN);
  const out: RecordSql.ListedRow[] = [];
  for (const r of rows) {
    // Open by the schema's own state key (`x-githost: {state: status}`), not front matter `state`.
    const value = strings(frontJson(r.front)[state.key])[0];
    if (state.closed !== null && value === state.closed) continue;
    const have = wordsOf(r.title);
    let shared = 0;
    for (const w of want) if (have.has(w)) shared += 1;
    const shorter = Math.min(want.size, have.size);
    if (shared >= 2 || (shorter > 0 && shared === shorter)) out.push(r);
    if (out.length >= Record_.SIMILAR_MAX) break;
  }
  return out;
}

/** The issue files in one state, within the board's capped read: their paths and projects. */
const COLUMN_ISSUES =
  "SELECT path, project, branch FROM (SELECT path, project, branch, " +
  "CAST(COALESCE(json_extract(front, ? || '[0]'), json_extract(front, ?)) AS TEXT) AS raw " +
  BOARD_RANGE +
  " ORDER BY path LIMIT ?) WHERE raw = ? ORDER BY path";

/**
 * A project's issue files in state `value` of `key` (a column a rename moves), among the first
 * BOARD_SCAN under it; `truncated` when there are more issue files under it than that.
 */
function columnIssues(
  sql: SqlStorage,
  project: string,
  key: string,
  value: string,
): {
  readonly issues: readonly {
    readonly path: string;
    readonly project: string;
    /** Null on the default branch; else the branch the index found it on. */
    readonly branch: string | null;
  }[];
  readonly truncated: boolean;
} {
  const under = project === "" ? "" : project + "/";
  const range = [
    under,
    project === "" ? PATH_END : project + "0",
    project,
    under.length,
    under,
  ];
  const k = pathOf(keyOr(key, "state"));
  const issues = sql
    .exec<{ path: string; project: string; branch: string | null }>(
      COLUMN_ISSUES,
      k,
      k,
      ...range,
      Record_.BOARD_SCAN,
      value,
    )
    .toArray();
  const truncated =
    sql.exec<{ n: number }>(BOARD_COUNT, ...range, Record_.BOARD_SCAN + 1).one()
      .n > Record_.BOARD_SCAN;
  return { issues, truncated };
}

/**
 * The first `n` cards of each open column of `project`'s board, as the board orders them (rank as
 * a number, then path): who is on top, for `next` (record-ops). The closed value and "no state"
 * aside. One bounded query (BOARD_SCAN rows).
 */
function columnTops(
  sql: SqlStorage,
  project: string,
  issuesFolder: string,
  n: number,
): Map<string, { readonly path: string; readonly front: string }[]> {
  const schema = RecordSchema.effectiveSchema(sql, project, issuesFolder);
  const column = keyOr(schema.state.key, "state");
  const order = keyOr(schema.rank, "rank");
  const dueKey = keyOr(schema.due, "due");
  const open = schema.state.values.filter((v) => v !== schema.state.closed);
  const under = project === "" ? "" : project + "/";
  const rows = sql
    .exec<CardRow & Record<string, SqlStorageValue>>(
      BOARD_CARDS,
      pathOf(column),
      pathOf(column),
      pathOf(order),
      pathOf(order),
      pathOf(dueKey),
      pathOf(dueKey),
      under,
      project === "" ? PATH_END : project + "0",
      project,
      under.length,
      under,
      // Issue files alone: `next` reads who is on top from front matter, as a push writes it.
      null,
      null,
      Record_.BOARD_SCAN,
      JSON.stringify(open),
      JSON.stringify(
        Object.fromEntries(
          Object.entries(RecordSchema.aliasesOf(schema.state)).filter(([, v]) =>
            open.includes(v),
          ),
        ),
      ),
      null,
      null,
      JSON.stringify([]),
      ...pageArgs({ column: null, offset: 0 }, n, false),
    )
    .toArray();
  const out = new Map<string, { path: string; front: string }[]>();
  for (const r of rows)
    if (r.place !== null)
      out.set(r.place, [
        ...(out.get(r.place) ?? []),
        { path: r.path, front: r.front },
      ]);
  return out;
}

export type { Page, ItemKeys, NamedParent, View, Writes };
export {
  moves,
  columnTops,
  DATE,
  PATH_END,
  BOARD_ALL,
  boardSums,
  itemOf,
  placedFront,
  accountsOf,
  ITEMS_SCAN,
  keyOr,
  strings,
  today,
  readBoard,
  frontJson,
  parentNamed,
  pickParent,
  resolveParent,
  similar,
  columnIssues,
  BOARD_OUTSIDE,
  BOARD_CARDS,
  BOARD_COUNT,
  COLUMN_ISSUES,
};
