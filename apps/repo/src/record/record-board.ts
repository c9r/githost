// The record's board and similar issues, read from the index (record_files) by the project's issue
// schema (record-schema.ts). Ported from the gateway's readBoard and similar issues, without what a
// board there also carried: projects below with schemas of their own (their cards read by the
// page's schema here), assignees' activity, children and the last comment.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import * as RecordSchema from "./record-schema.ts";
import * as RecordSql from "./record-sql.ts";
import * as Record_ from "./record.ts";

/** SQL: whether the text `x` is a plain decimal (a rank compared as a number). */
const NUMERIC = (x: string): string => `(
  (CASE WHEN substr(${x}, 1, 1) = '-' THEN substr(${x}, 2) ELSE ${x} END) GLOB '[0-9]*'
  AND (CASE WHEN substr(${x}, 1, 1) = '-' THEN substr(${x}, 2) ELSE ${x} END) NOT GLOB '*[^0-9.]*'
  AND ${x} NOT GLOB '*.*.*' AND ${x} NOT GLOB '*.')`;

/** A key a schema names is quoted into a JSON path; one that doesn't fit is read as no key. */
const KEY = /^[A-Za-z0-9_-]{1,64}$/;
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

type CardRow = {
  readonly path: string;
  readonly project: string;
  readonly number: number | null;
  readonly title: string;
  readonly front: string;
  readonly changed_at: number | null;
  readonly branch: string | null;
  readonly diverged: number;
  readonly raw: string | null;
  readonly place: string | null;
  readonly rnk: string | null;
  readonly due: string | null;
  readonly total: number;
};

/**
 * A project's board: two bounded queries (the unlisted states, the cards a column shows) and one for
 * the shown cards' comment counts. `project` must be a project ("" the root); `due`, YYYY-MM-DD.
 */
function readBoard(
  sql: SqlStorage,
  project: string,
  due: string | null,
  issuesFolder: string | null,
  now: number,
): Record_.Board {
  const pending = RecordSql.metaGet(sql, "issues_cursor") !== undefined;
  const builtFrom = RecordSql.metaGet(sql, "issues_from") ?? null;
  if (issuesFolder === null)
    return {
      project,
      schema: null,
      due,
      pending,
      builtFrom,
      columns: [],
      outside: [],
      outsideMore: false,
    };
  const schema = RecordSchema.effectiveSchema(sql, project, issuesFolder);
  const column = schema.state.key;
  const order = schema.rank;
  const dueKey = KEY.test(schema.due) ? schema.due : "due";
  const listed = schema.state.values;
  const path = (k: string): string => (KEY.test(k) ? `$."${k}"` : "$.\u0000");
  const under = project === "" ? "" : project + "/";
  const cards = `WITH b AS (
       SELECT f.path, f.project, n.number, f.title, f.front, f.changed_at, f.branch, f.diverged,
         CAST(COALESCE(json_extract(f.front, ? || '[0]'), json_extract(f.front, ?)) AS TEXT) AS raw,
         CAST(COALESCE(json_extract(f.front, ? || '[0]'), json_extract(f.front, ?)) AS TEXT) AS rnk,
         CAST(COALESCE(json_extract(f.front, ? || '[0]'), json_extract(f.front, ?)) AS TEXT) AS due
       FROM record_files f LEFT JOIN issue_numbers n ON n.kind = 'file' AND n.path = f.path
       WHERE f.kind = 'issue' AND (f.project = ? OR substr(f.project, 1, ?) = ?)
     ), c AS (
       SELECT *, CASE WHEN raw IN (SELECT value FROM json_each(?)) THEN raw END AS col,
         CASE WHEN rnk IS NOT NULL AND ${NUMERIC("rnk")} THEN CAST(rnk AS REAL) END AS num
       FROM b
       WHERE ? IS NULL OR (due GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND due <= ?)
     )`;
  const args = [
    path(column),
    path(column),
    path(order),
    path(order),
    path(dueKey),
    path(dueKey),
    project,
    under.length,
    under,
    JSON.stringify(listed),
    due,
    due,
  ];
  // States in use that the schema doesn't list, most used first: columns of their own.
  const outsideRows = sql
    .exec<{ value: string; count: number }>(
      `${cards}
       SELECT raw AS value, COUNT(*) AS count FROM c WHERE col IS NULL AND raw IS NOT NULL AND raw <> ''
       GROUP BY raw ORDER BY count DESC, raw LIMIT ?`,
      ...args,
      Record_.OUTSIDE_COLUMNS + 1,
    )
    .toArray();
  const outside = outsideRows.slice(0, Record_.OUTSIDE_COLUMNS);
  const rows = sql
    .exec<CardRow & Record<string, SqlStorageValue>>(
      `${cards}, p AS (
         SELECT *, COALESCE(col, CASE WHEN raw IN (SELECT value FROM json_each(?)) THEN raw END) AS place FROM c
       ), n AS (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY place ORDER BY num IS NULL, num, path) AS rn,
           COUNT(*) OVER (PARTITION BY place) AS total FROM p
       )
       SELECT path, project, number, title, front, changed_at, branch, diverged, raw, place, rnk, due, total
       FROM n WHERE rn <= ? ORDER BY rn`,
      ...args,
      JSON.stringify(outside.map((o) => o.value)),
      Record_.PAGE_CARDS,
    )
    .toArray();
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
    {
      value: string | null;
      count: number;
      cards: Record_.Card[];
      unlisted: boolean;
    }
  >();
  const col = (v: string | null) => {
    let c = byValue.get(v);
    if (c === undefined) {
      c = {
        value: v,
        count: 0,
        cards: [],
        unlisted: v !== null && !listed.includes(v),
      };
      byValue.set(v, c);
    }
    return c;
  };
  const day = today(now);
  for (const r of rows) {
    const front = JSON.parse(r.front) as Record<string, unknown>;
    const c = col(r.place);
    c.count = r.total;
    const d = r.due !== null && DATE.test(r.due) ? r.due : null;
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
        (schema.state.closed === null || r.raw !== schema.state.closed),
    });
  }
  const columns: Record_.Column[] = [];
  const none = byValue.get(null);
  if (none !== undefined) columns.push(none);
  // Unlisted states in use, before the closed column, so what's still open reads before what's done.
  const extra = outside.flatMap((o) => {
    const c = byValue.get(o.value);
    return c === undefined ? [] : [c];
  });
  const closedAt =
    schema.state.closed === null ? -1 : listed.indexOf(schema.state.closed);
  listed.forEach((v, i) => {
    if (i === closedAt) columns.push(...extra);
    columns.push(
      byValue.get(v) ?? { value: v, count: 0, cards: [], unlisted: false },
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
      states: listed,
      closed: schema.state.closed,
    },
    due,
    pending,
    builtFrom,
    columns,
    outside,
    outsideMore: outsideRows.length > Record_.OUTSIDE_COLUMNS,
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
 * shorter title. Reads the newest SIMILAR_SCAN open issues (by their last change), at most SIMILAR_MAX.
 */
function similar(
  sql: SqlStorage,
  title: string,
  closed: string | null,
): RecordSql.ListedRow[] {
  const want = wordsOf(title);
  if (want.size === 0) return [];
  const rows = RecordSql.selectOpenIssues(sql, closed, Record_.SIMILAR_SCAN);
  const out: RecordSql.ListedRow[] = [];
  for (const r of rows) {
    const have = wordsOf(r.title);
    let shared = 0;
    for (const w of want) if (have.has(w)) shared += 1;
    const shorter = Math.min(want.size, have.size);
    if (shared >= 2 || (shorter > 0 && shared === shorter)) out.push(r);
    if (out.length >= Record_.SIMILAR_MAX) break;
  }
  return out;
}

export { readBoard, similar };
