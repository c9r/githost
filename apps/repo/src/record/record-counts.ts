// GET /record/counts: what a project's issues' front matter holds, counted (main's readValueCounts,
// docs/api/record.md "Value counts"): per key, how many issues use it and as which type, and its
// most used values. Main kept the counts in tables of their own, folded in by every pass; here
// they're counted from the issue index when asked, in one DO SQL statement over the project's first
// BOARD_SCAN issue files by path (as the board reads them), so no table has to be kept in step.
// No subrequest: the route's can() (contents:read) is the only one.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import type * as Repo from "../repo/repo.ts";
import * as RecordSql from "./record-sql.ts";
import * as Record_ from "./record.ts";

/** One row of the counting statement: a key's type count (`k`), or a value's (`v`). */
type CountRow = {
  readonly what: "k" | "v";
  readonly key: string;
  readonly type: Record_.ValueType | null;
  readonly value: string | null;
  readonly n: number;
};

// The scanned issues' front-matter entries; each scalar's type as main's valueTypeOf tells it (a
// date, YYYY-MM-DD with a time allowed after it; a number, -?digits(.digits)?; else a string), and
// each list item once per issue. Values longer than COUNTS_VALUE_CHARS, or blank, aren't counted.
const COUNT_SQL = `
WITH scan AS (
  SELECT path, front FROM record_files WHERE kind = 'issue' AND project = ? ORDER BY path LIMIT ?
),
entry AS (
  SELECT s.path AS path, j.key AS key, j.type AS jt, CAST(j.value AS TEXT) AS value,
    CASE WHEN substr(CAST(j.value AS TEXT), 1, 1) = '-' THEN substr(CAST(j.value AS TEXT), 2) ELSE CAST(j.value AS TEXT) END AS digits
  FROM scan s, json_each(s.front) j
  WHERE j.type <> 'object'
),
typed AS (
  SELECT path, key, jt, value,
    CASE
      WHEN jt = 'array' THEN 'list'
      WHEN value GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
        OR value GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9][T ]*' THEN 'date'
      WHEN digits <> '' AND digits NOT GLOB '*[^0-9.]*' AND digits NOT GLOB '.*'
        AND digits NOT GLOB '*.' AND digits NOT GLOB '*.*.*' THEN 'number'
      ELSE 'string'
    END AS type
  FROM entry
)
SELECT 'k' AS what, key, type, NULL AS value, COUNT(*) AS n FROM typed GROUP BY key, type
UNION ALL
SELECT 'v', key, NULL, value, COUNT(*) FROM typed
  WHERE jt <> 'array' AND trim(value) <> '' AND length(value) <= ?
  GROUP BY key, value
UNION ALL
SELECT 'v', t.key, NULL, i.value, COUNT(DISTINCT t.path) FROM typed t, json_each(t.value) i
  WHERE t.jt = 'array' AND i.type = 'text' AND trim(i.value) <> '' AND length(i.value) <= ?
  GROUP BY t.key, i.value`;

/** Mutable while counting; answered as Record_.KeyCounts. */
interface Tally {
  count: number;
  readonly types: Partial<Record<Record_.ValueType, number>>;
  readonly values: { value: string; count: number }[];
}

/**
 * A project's value counts: 404 for a project the record doesn't have, or where issues are turned
 * off (`issues: []`); before the first pass, none, `pending`.
 */
function readCounts(
  access: Repo.ContextAccess,
  project: string,
): Record_.ValueCounts {
  const { sql } = access.context;
  if (project !== "" && RecordSql.selectProject(sql, project) === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no project at ${project}`,
    });
  const summary = RecordSql.selectSummary(sql);
  if (
    summary !== undefined &&
    summary.githost !== 0 &&
    (JSON.parse(summary.body) as Record_.Stored).config.issues === null
  )
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "issues are turned off here (`issues: []` in .githost/config)",
    });
  return countsOf(sql, project, {
    pending:
      summary === undefined ||
      RecordSql.metaGet(sql, "issues_cursor") !== undefined,
  });
}

function countsOf(
  sql: SqlStorage,
  project: string,
  state: { readonly pending: boolean },
): Record_.ValueCounts {
  const issues = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM record_files WHERE kind = 'issue' AND project = ?",
      project,
    )
    .one().n;
  const tallies = new Map<string, Tally>();
  const tally = (key: string): Tally => {
    let t = tallies.get(key);
    if (t === undefined)
      tallies.set(key, (t = { count: 0, types: {}, values: [] }));
    return t;
  };
  for (const r of sql.exec<CountRow>(
    COUNT_SQL,
    project,
    Record_.BOARD_SCAN,
    Record_.COUNTS_VALUE_CHARS,
    Record_.COUNTS_VALUE_CHARS,
  )) {
    const t = tally(r.key);
    if (r.what === "k" && r.type !== null) {
      t.count += r.n;
      t.types[r.type] = r.n;
    } else if (r.value !== null) t.values.push({ value: r.value, count: r.n });
  }
  const known = [...tallies.entries()].sort(([a, x], [b, y]) =>
    x.count !== y.count ? y.count - x.count : a < b ? -1 : 1,
  );
  const keys = known
    .slice(0, Record_.COUNTS_KEYS)
    .map(([key, t]): Record_.KeyCounts => {
      const values = t.values.toSorted((x, y) =>
        x.count !== y.count
          ? y.count - x.count
          : x.value < y.value
            ? -1
            : x.value > y.value
              ? 1
              : 0,
      );
      return {
        key,
        count: t.count,
        types: t.types,
        values: values.slice(0, Record_.COUNTS_VALUES),
        values_complete: values.length <= Record_.COUNTS_VALUES,
      };
    });
  return {
    project,
    issues,
    keys,
    keys_complete: known.length <= Record_.COUNTS_KEYS,
    issues_complete: issues <= Record_.BOARD_SCAN,
    pending: state.pending,
  };
}

export { readCounts };
