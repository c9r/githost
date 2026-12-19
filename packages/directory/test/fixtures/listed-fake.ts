// listedProjects' two statements (project-reads.ts), answered over a test's rows as D1 answers them,
// for fakes of the directory where no SQLite runs (api's and mcp's suites run in workerd). It reads
// the statement's own words and parameters, so a caller's scope, ProjectsSeen, order and cursor reach
// it as they reach D1; project-reads.test.ts holds the SQL itself to the same answers on SQLite.

/** A Project's row as listedProjects selects it, with the repositories it's linked to. */
export interface ListedRow {
  readonly id: number;
  readonly owner_id: number;
  readonly login: string;
  readonly type: "User" | "Organization";
  readonly number: number;
  readonly title: string;
  readonly public: number;
  readonly closed: number;
  readonly template: number;
  readonly folder: string | null;
  readonly short_description: string | null;
  readonly readme: string | null;
  readonly items: number;
  readonly fields: number;
  readonly created_at: number;
  readonly updated_at: number;
  readonly repos: readonly number[];
}

/** The scope and the caller's filter both statements open with. */
const WHERE =
  /WHERE (l\.repo_id|p\.owner_id) = \? AND p\.title_lc LIKE \? ESCAPE '\\' AND \(p\.public = 1 OR p\.owner_id = \? OR p\.owner_id = \?\)/;

/** An owner's kept counts (project_counts, directory 0018), as keptCounts reads them. */
const KEPT =
  /^SELECT (.+) AS n, (.+) AS closed FROM project_counts WHERE owner_id = \?$/;

const COUNTED = "SELECT count(*) AS n, coalesce(sum(p.closed), 0) AS closed";

/** A sort column as the statement's ORDER BY names it, read off a row. */
const KEYS: Readonly<Record<string, (r: ListedRow) => number | string>> = {
  updated_at: (r) => r.updated_at,
  created_at: (r) => r.created_at,
  title_lc: (r) => r.title.toLowerCase(),
  number: (r) => r.number,
};

/** LIKE's pattern back to the words it holds: `%…%`, with `\` escaping `\`, `%` and `_`. */
const wordsOf = (like: unknown): string =>
  String(like).slice(1, -1).replace(/\\(.)/g, "$1");

/**
 * The rows `sql` answers if it is one of listedProjects' statements, else undefined: the counts'
 * one row, or the page (at most its LIMIT, past its cursor, in its order).
 */
export function listedAnswer(
  sql: string,
  params: readonly unknown[],
  rows: readonly ListedRow[],
): unknown[] | undefined {
  const kept = KEPT.exec(sql);
  if (kept !== null) {
    const own = rows.filter((r) => r.owner_id === params[0]);
    if (own.length === 0) return [];
    const column: Readonly<Record<string, number>> = {
      n: own.length,
      closed: own.filter((r) => r.closed === 1).length,
      public: own.filter((r) => r.public === 1).length,
      public_closed: own.filter((r) => r.public === 1 && r.closed === 1).length,
    };
    // A column, a column less another, or 0: what keptCounts selects.
    const value = (expr: string): number =>
      expr
        .split(" - ")
        .map((term) => column[term] ?? Number(term))
        .reduce((a, b) => a - b);
    return [{ n: value(kept[1] ?? ""), closed: value(kept[2] ?? "") }];
  }
  const where = WHERE.exec(sql);
  if (where === null) return undefined;
  const [key, like, viewer, inside, ...rest] = params;
  const repo = where[1] === "l.repo_id";
  const words = wordsOf(like);
  const matched = rows.filter(
    (r) =>
      (repo ? r.repos.includes(Number(key)) : r.owner_id === key) &&
      r.title.toLowerCase().includes(words) &&
      (r.public === 1 || r.owner_id === viewer || r.owner_id === inside) &&
      (!sql.includes(" AND p.public = 1") || r.public === 1) &&
      (!sql.includes(" AND p.public = 0") || r.public === 0),
  );
  if (sql.startsWith(COUNTED))
    return [
      {
        n: matched.length,
        closed: matched.filter((r) => r.closed === 1).length,
      },
    ];
  let at = 0;
  const closed = sql.includes(" AND p.closed = ?") ? rest[at++] : undefined;
  const after = sql.includes("p.id FROM projects p WHERE p.id = ?")
    ? rest[at++]
    : undefined;
  const limit = Number(rest[at]);
  const order = /ORDER BY p\.(\w+) (ASC|DESC)/.exec(sql);
  const keyOf = KEYS[order?.[1] ?? ""];
  if (order === null || keyOf === undefined)
    throw new Error("listedAnswer reads no order in: " + sql);
  const sign = order[2] === "DESC" ? -1 : 1;
  const cmp = (x: ListedRow, y: ListedRow): number => {
    const kx = keyOf(x);
    const ky = keyOf(y);
    return sign * (kx < ky ? -1 : kx > ky ? 1 : x.id - y.id);
  };
  const cursor = rows.find((r) => r.id === after);
  if (after !== undefined && cursor === undefined) return [];
  return matched
    .filter((r) => closed === undefined || r.closed === closed)
    .filter((r) => cursor === undefined || cmp(r, cursor) > 0)
    .sort(cmp)
    .slice(0, limit)
    .map(({ repos: _repos, ...row }) => row);
}
