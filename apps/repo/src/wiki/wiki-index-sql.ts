// The wiki's index of its pages' text (migrations/wiki-index): a row a page, its FTS5 index kept by
// triggers, and the commit they're whole at.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/wiki-index/0001-pages.sql";
import type * as Repo from "../repo/repo.ts";
import { CLOSE, OPEN } from "./wiki-query.ts";

const wikiIndexMigrations: readonly Migration[] = [
  { aspect: "wiki-index", version: 1, name: "pages", sql: migration0001 },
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

/** How many pages match. */
function countMatches(sql: SqlStorage, match: string): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM wiki_pages_fts WHERE wiki_pages_fts MATCH ?",
      match,
    )
    .one().n;
}

interface Match {
  readonly id: number;
  readonly score: number;
}

/** The matching pages from `offset`, best first (BM25). */
function selectMatches(
  sql: SqlStorage,
  match: string,
  limit: number,
  offset: number,
): Match[] {
  return sql
    .exec<{ id: number; score: number }>(
      `SELECT rowid AS id, -bm25(wiki_pages_fts, ${String(TITLE_WEIGHT)}.0, 1.0) AS score
       FROM wiki_pages_fts WHERE wiki_pages_fts MATCH ?
       ORDER BY score DESC, rowid LIMIT ? OFFSET ?`,
      match,
      limit,
      offset,
    )
    .toArray();
}

interface MarkedPage {
  readonly path: string;
  readonly blob: Repo.Oid;
  /** Title and text with OPEN and CLOSE around each match. */
  readonly title: string;
  readonly body: string;
}

/** Page `id` with what `match` found marked, by the index's own reading of the words. */
function selectMarked(sql: SqlStorage, match: string, id: number): MarkedPage {
  const [r] = sql
    .exec<{ path: string; blob: string; title: string; body: string }>(
      `SELECT p.path, p.blob, highlight(wiki_pages_fts, 0, ?1, ?2) AS title,
         highlight(wiki_pages_fts, 1, ?1, ?2) AS body
       FROM wiki_pages_fts JOIN wiki_pages p ON p.id = wiki_pages_fts.rowid
       WHERE wiki_pages_fts MATCH ?3 AND wiki_pages_fts.rowid = ?4`,
      OPEN,
      CLOSE,
      match,
      id,
    )
    .toArray();
  if (r === undefined) throw new Error("a matched page has no row");
  return r;
}

export {
  wikiIndexMigrations as migrations,
  clear,
  countMatches,
  deletePages,
  insertPage,
  selectBlobs,
  selectIndexed,
  selectMarked,
  selectMatches,
  setIndexed,
};
