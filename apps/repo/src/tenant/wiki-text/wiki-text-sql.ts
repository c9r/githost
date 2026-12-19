// The wiki-text aspect's tables (migrations/wiki-text): a row a page and its words in FTS5.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/wiki-text/0001-pages.sql";
import type * as WikiText from "./wiki-text.ts";

const wikiTextMigrations: readonly Migration[] = [
  { aspect: "wiki-text", version: 1, name: "pages", sql: migration0001 },
];

/** Write `page`, replacing what its repository sent for that file before. */
function upsertPage(sql: SqlStorage, page: WikiText.Page): void {
  const { id } = sql
    .exec<{ id: number }>(
      "INSERT INTO wiki_text (repo_id, path, title, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (repo_id, path) DO UPDATE SET title = excluded.title, " +
        "updated_at = excluded.updated_at, updated_by = excluded.updated_by RETURNING id",
      page.repoId,
      page.path,
      page.title,
      page.updatedAt,
      page.updatedBy,
    )
    .one();
  sql.exec("DELETE FROM wiki_text_fts WHERE rowid = ?", id);
  sql.exec(
    "INSERT INTO wiki_text_fts (rowid, title, text) VALUES (?, ?, ?)",
    id,
    page.title,
    page.text,
  );
}

function removePage(sql: SqlStorage, repoId: number, path: string): void {
  // The index entry first: its subquery reads the row about to go.
  sql.exec(
    "DELETE FROM wiki_text_fts WHERE rowid IN (SELECT id FROM wiki_text WHERE repo_id = ? AND path = ?)",
    repoId,
    path,
  );
  sql.exec(
    "DELETE FROM wiki_text WHERE repo_id = ? AND path = ?",
    repoId,
    path,
  );
}

/** Every page of `repoId`'s wiki: the repository left this Tenant. */
function removeRepoPages(sql: SqlStorage, repoId: number): void {
  sql.exec(
    "DELETE FROM wiki_text_fts WHERE rowid IN (SELECT id FROM wiki_text WHERE repo_id = ?)",
    repoId,
  );
  sql.exec("DELETE FROM wiki_text WHERE repo_id = ?", repoId);
}

export {
  wikiTextMigrations as migrations,
  removePage,
  removeRepoPages,
  upsertPage,
};
