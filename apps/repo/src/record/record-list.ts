// A board's list layout (GET /record/board?layout=list), for a roadmap: the project's issue files
// read once, as the board reads them (at most BOARD_SCAN), filtered by a view's query, then one flat
// list of the dated cards by where they begin (start, else due), then due, then path, and with include=undated the open cards
// with neither date after them. Children are counted among the files read.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as ViewQuery from "@githost/lib/view-query";
import * as RecordBoard from "./record-board.ts";
import * as RecordSchema from "./record-schema.ts";
import * as RecordSql from "./record-sql.ts";
import * as Record_ from "./record.ts";

/** What a list is asked for. */
interface ListAsk {
  /** A view's written query; "" for none. */
  readonly q: string;
  /** The viewer's login, for `@me`. */
  readonly me: string | undefined;
  /** Add the open cards with neither date, after the dated ones. */
  readonly undated: boolean;
  /** The cursor a page gave as `next`; null for the first page. */
  readonly after: string | null;
  /** The viewer may write the default branch. */
  readonly canWrite: boolean;
}

/** Where a card sits: dated (0) or undated (1), then where it begins (its start, else its due), due and path. */
type Place = readonly [number, string, string, string];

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

/** Order two places: dated before undated, then start, due and path ("" sorts as no date, last). */
function compare(a: Place, b: Place): number {
  for (let i = 0; i < 4; i++) {
    const x = a[i] ?? "";
    const y = b[i] ?? "";
    if (x === y) continue;
    if (i === 1 || i === 2) {
      if (x === "") return 1;
      if (y === "") return -1;
    }
    return x < y ? -1 : 1;
  }
  return 0;
}

/** A cursor as a page gives it: its last card's place, as JSON. */
function cursorOf(p: Place): string {
  return JSON.stringify(p);
}

/** A cursor read back: null for the first page; a 422 when it isn't one a page gave. */
function placeOf(cursor: string | null): Place | null {
  if (cursor === null || cursor === "") return null;
  try {
    const v: unknown = JSON.parse(cursor);
    if (
      Array.isArray(v) &&
      v.length === 4 &&
      typeof v[0] === "number" &&
      v.slice(1).every((x) => typeof x === "string")
    )
      return [v[0], String(v[1]), String(v[2]), String(v[3])];
  } catch {
    // Not JSON: refused below.
  }
  throw new HttpError({
    status: 422,
    type: "validation",
    message: "after: not a cursor a page gave (its next)",
  });
}

/**
 * A project's list layout: one read of its issue files (BOARD_ALL, at most BOARD_SCAN), one count
 * of whether there were more, and one read of the titles of parents outside them. `project` must be
 * a project ("" the root).
 */
function readList(
  sql: SqlStorage,
  project: string,
  issuesFolder: string | null,
  now: number,
  ask: ListAsk,
): Record_.BoardList {
  const pending = RecordSql.metaGet(sql, "issues_cursor") !== undefined;
  const builtFrom = RecordSql.metaGet(sql, "issues_from") ?? null;
  const day = RecordBoard.today(now);
  const empty = { text: ask.q, errors: [], strange: [], matched: 0, read: 0 };
  if (issuesFolder === null)
    return {
      project,
      layout: "list",
      schema: null,
      pending,
      builtFrom,
      cards: [],
      next: null,
      query: empty,
      truncated: false,
    };
  const schema = RecordSchema.effectiveSchema(sql, project, issuesFolder);
  const keys: RecordBoard.ItemKeys = {
    column: RecordBoard.keyOr(schema.state.key, "state"),
    order: RecordBoard.keyOr(schema.rank, "rank"),
    dueKey: RecordBoard.keyOr(schema.due, "due"),
    startKey: RecordBoard.keyOr(schema.start, "start"),
    parentKey: RecordBoard.keyOr(schema.parent, "parent"),
    closed: schema.state.closed,
  };
  const under = project === "" ? "" : project + "/";
  const range = [
    under,
    project === "" ? RecordBoard.PATH_END : project + "0",
    project,
    under.length,
    under,
  ];
  const all = sql
    .exec<{
      path: string;
      project: string;
      number: number | null;
      title: string;
      front: string;
      changed_at: number | null;
      branch: string | null;
      diverged: number;
    }>(RecordBoard.BOARD_ALL, ...range, Record_.BOARD_SCAN)
    .toArray();
  const truncated =
    sql
      .exec<{
        n: number;
      }>(RecordBoard.BOARD_COUNT, ...range, Record_.BOARD_SCAN + 1)
      .one().n > Record_.BOARD_SCAN;
  const dated = ViewQuery.matcher(ask.q, { me: ask.me, today: day });
  // An undated card has no span for `during:` to overlap: it's matched by the rest of the query.
  const undated = ViewQuery.matcher(
    ViewQuery.setQualifier(ask.q, "during", null),
    { me: ask.me, today: day },
  );
  const seen = new Set<string>();
  const items = all.map((r) => {
    const front = JSON.parse(r.front) as Record<string, unknown>;
    for (const k of Object.keys(front)) seen.add(k);
    const item = RecordBoard.itemOf(r, front, keys);
    const written = item.parent?.path ?? null;
    return {
      r,
      front,
      item,
      parent: written === null ? null : resolveParent(r.path, written),
    };
  });
  const titles = new Map(all.map((r) => [r.path, r.title]));
  const pastDue = (i: ViewQuery.Item) =>
    i.due !== null && i.due < day && !i.closed;
  // Children among the files read, by their resolved parent.
  const children = new Map<
    string,
    { total: number; closed: number; late: number }
  >();
  for (const { item, parent } of items) {
    if (parent === null) continue;
    const c = children.get(parent) ?? { total: 0, closed: 0, late: 0 };
    c.total++;
    if (item.closed) c.closed++;
    if (pastDue(item)) c.late++;
    children.set(parent, c);
  }
  const kept = items.flatMap((x) => {
    const hasDate = x.item.start !== null || x.item.due !== null;
    if (hasDate ? !dated.test(x.item) : !ask.undated || x.item.closed)
      return [];
    if (!hasDate && !undated.test(x.item)) return [];
    const place: Place = [
      hasDate ? 0 : 1,
      x.item.start ?? x.item.due ?? "",
      x.item.due ?? "",
      x.r.path,
    ];
    return [{ ...x, place }];
  });
  kept.sort((a, b) => compare(a.place, b.place));
  const after = placeOf(ask.after);
  const rest =
    after === null ? kept : kept.filter((k) => compare(k.place, after) > 0);
  const page = rest.slice(0, Record_.LIST_CARDS);
  // Parents outside the files read: their titles in one more read.
  const outside = [
    ...new Set(
      page.flatMap((k) =>
        k.parent !== null && !titles.has(k.parent) ? [k.parent] : [],
      ),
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
  const listed = schema.state.values;
  const cards = page.map(({ r, front, item, parent }): Record_.ListCard => ({
    path: r.path,
    project: r.project,
    number: r.number,
    title: r.title,
    state: item.state,
    column:
      item.state !== null && listed.includes(item.state) ? item.state : null,
    start: item.start,
    due: item.due,
    pastDue: pastDue(item),
    rank: RecordBoard.strings(front[keys.order])[0] ?? null,
    parent:
      parent === null
        ? null
        : { path: parent, title: titles.get(parent) ?? null },
    children: children.get(r.path) ?? { total: 0, closed: 0, late: 0 },
    assignees: item.assignees,
    labels: item.labels,
    movable: ask.canWrite && r.branch === null,
  }));
  const last = page.at(-1);
  const query = dated.query;
  return {
    project,
    layout: "list",
    schema: {
      source: schema.source,
      warnings: schema.warnings,
      start: keys.startKey,
      due: keys.dueKey,
      states: listed,
      closed: schema.state.closed,
    },
    pending,
    builtFrom,
    cards,
    next:
      last !== undefined && rest.length > page.length
        ? cursorOf(last.place)
        : null,
    query: {
      text: query.text,
      errors: query.errors.map((e) => ({
        start: e.start,
        end: e.end,
        token: e.token,
        message: e.message,
      })),
      strange: ViewQuery.strangeKeys(query, [...seen]).map((x) => ({
        key: x.key,
        suggest: x.suggest ?? null,
      })),
      matched: kept.length,
      read: all.length,
    },
    truncated,
  };
}

export type { ListAsk };
export { readList, resolveParent };
