// The wiki's index of its pages' text (migrations/wiki-index): a row a page, its FTS5 index kept by
// triggers, and the commit they're whole at.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/wiki-index/0001-pages.sql";
import migration0002 from "../../migrations/wiki-index/0002-page-size.sql";
import migration0003 from "../../migrations/wiki-index/0003-share.sql";
import type * as Repo from "../repo/repo.ts";
import { CLOSE, OPEN } from "./wiki-query.ts";

const wikiIndexMigrations: readonly Migration[] = [
  { aspect: "wiki-index", version: 1, name: "pages", sql: migration0001 },
  { aspect: "wiki-index", version: 2, name: "page-size", sql: migration0002 },
  { aspect: "wiki-index", version: 3, name: "share", sql: migration0003 },
];

/** A word in a page's title counts this many times one in its text. */
const TITLE_WEIGHT = 4;

interface Indexed {
  readonly tip: Repo.Oid;
  readonly truncated: boolean;
}

/** The commit the rows were last whole at; undefined before the first. */
function selectIndexed(sql: SqlStorage): Indexed | undefined {
  const [r] = sql
    .exec<{ tip: string; truncated: number }>(
      "SELECT tip, truncated FROM wiki_indexed WHERE id = 1",
    )
    .toArray();
  return r === undefined
    ? undefined
    : { tip: r.tip, truncated: r.truncated !== 0 };
}

function setIndexed(sql: SqlStorage, i: Indexed): void {
  sql.exec(
    "INSERT INTO wiki_indexed (id, tip, truncated) VALUES (1, ?, ?) " +
      "ON CONFLICT (id) DO UPDATE SET tip = excluded.tip, truncated = excluded.truncated",
    i.tip,
    i.truncated ? 1 : 0,
  );
}

/** Each indexed page's file and its blob. */
function selectBlobs(sql: SqlStorage): Map<string, Repo.Oid> {
  return new Map(
    sql
      .exec<{ path: string; blob: string }>("SELECT path, blob FROM wiki_pages")
      .toArray()
      .map((r) => [r.path, r.blob]),
  );
}

/** Forget the pages at `paths`: their rows, and their words in the index. */
function deletePages(sql: SqlStorage, paths: readonly string[]): void {
  if (paths.length === 0) return;
  sql.exec(
    "DELETE FROM wiki_pages WHERE path IN (SELECT value FROM json_each(?))",
    JSON.stringify(paths),
  );
}

/** Forget everything: the wiki has no branch to be whole at. */
function clear(sql: SqlStorage): void {
  sql.exec("DELETE FROM wiki_indexed");
  sql.exec("DELETE FROM wiki_pages");
}

/** Index a page, unless its file is there already (another step's). */
function insertPage(
  sql: SqlStorage,
  p: {
    readonly path: string;
    readonly blob: Repo.Oid;
    readonly title: string;
    readonly body: string;
  },
): void {
  sql.exec(
    "INSERT INTO wiki_pages (path, blob, title, body) VALUES (?, ?, ?, ?) ON CONFLICT (path) DO NOTHING",
    p.path,
    p.blob,
    p.title,
    p.body,
  );
}

/** A page still to hand the repository: as indexed now, or gone (`page` undefined). */
interface ToShare {
  readonly path: string;
  /** As marked: what to clear once it's sent. Null for a page that went. */
  readonly marked: Repo.Oid | null;
  readonly page: { readonly title: string; readonly body: string } | undefined;
}

/** At most `limit` pages still to share, by path, through its key: a page is one row, gone or not. */
function selectToShare(sql: SqlStorage, limit: number): ToShare[] {
  return sql
    .exec<{
      path: string;
      marked: string | null;
      title: string | null;
      body: string | null;
    }>(
      "SELECT o.path, o.blob AS marked, p.title, p.body FROM wiki_share_out o " +
        "LEFT JOIN wiki_pages p ON p.path = o.path ORDER BY o.path LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => ({
      path: r.path,
      marked: r.marked,
      page:
        r.title === null || r.body === null
          ? undefined
          : { title: r.title, body: r.body },
    }));
}

/** The repository has `sent`: clear each mark not changed meanwhile. */
function clearShared(sql: SqlStorage, sent: readonly ToShare[]): void {
  for (const s of sent)
    sql.exec(
      "DELETE FROM wiki_share_out WHERE path = ? AND blob IS ?",
      s.path,
      s.marked,
    );
}

/** Every page again: the repository's Tenant changed, and the new one has none of them. */
function markAllShared(sql: SqlStorage): void {
  sql.exec(
    "INSERT INTO wiki_share_out (path, blob) SELECT path, blob FROM wiki_pages WHERE true ORDER BY path " +
      "ON CONFLICT (path) DO UPDATE SET blob = excluded.blob",
  );
}

/** How many pages match. */
function countMatches(sql: SqlStorage, match: string): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM wiki_pages_fts WHERE wiki_pages_fts MATCH ?",
      match,
    )
    .one().n;
}

/** A matching page as the index has it: its text, with OPEN and CLOSE around each match. */
interface Found {
  readonly id: number;
  readonly score: number;
  readonly title: string;
  readonly body: string;
}

/**
 * The matching pages from `offset`, best first (BM25, a title's words weighted), each marked by the
 * index's own reading of the words. FTS5 orders by `rank` itself, so the marks are made for the pages
 * answered alone. One scan: a lookup of one match by rowid, joined to its row, marked another row's
 * text in workerd (wiki-search.test.ts, "answers each page with its own title").
 */
function selectFound(
  sql: SqlStorage,
  match: string,
  limit: number,
  offset: number,
): Found[] {
  return sql
    .exec<{ id: number; score: number; title: string; body: string }>(
      `SELECT rowid AS id, -rank AS score,
         highlight(wiki_pages_fts, 0, ?, ?) AS title, highlight(wiki_pages_fts, 1, ?, ?) AS body
       FROM wiki_pages_fts
       WHERE wiki_pages_fts MATCH ? AND rank MATCH 'bm25(${String(TITLE_WEIGHT)}.0, 1.0)'
       ORDER BY rank LIMIT ? OFFSET ?`,
      OPEN,
      CLOSE,
      OPEN,
      CLOSE,
      match,
      limit,
      offset,
    )
    .toArray();
}

/** The files and blobs of pages `ids`, by id. */
function selectFiles(
  sql: SqlStorage,
  ids: readonly number[],
): Map<number, { readonly path: string; readonly blob: Repo.Oid }> {
  if (ids.length === 0) return new Map();
  return new Map(
    sql
      .exec<{ id: number; path: string; blob: string }>(
        "SELECT id, path, blob FROM wiki_pages WHERE id IN (SELECT value FROM json_each(?))",
        JSON.stringify(ids),
      )
      .toArray()
      .map((r) => [r.id, { path: r.path, blob: r.blob }]),
  );
}

export type { ToShare };
export {
  wikiIndexMigrations as migrations,
  clear,
  clearShared,
  countMatches,
  deletePages,
  insertPage,
  markAllShared,
  selectBlobs,
  selectFiles,
  selectFound,
  selectIndexed,
  selectToShare,
  setIndexed,
};
