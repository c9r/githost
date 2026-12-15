// The involved aspect's tables: involvement search's snapshots and their full-text index. Only this
// module writes them. A snapshot older than the one held is ignored.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/involved/0001-involved.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Inbox from "../inbox.ts";

const involvedMigrations: readonly Migration[] = [
  { aspect: "involved", version: 1, name: "involved", sql: migration0001 },
];

type InvolvedRow = {
  readonly involvedId: number;
  readonly repoId: number;
  readonly kind: Inbox.Involved["kind"];
  readonly key: string;
  readonly title: string;
  readonly body: string;
  readonly authorId: number | null;
  readonly updatedAt: number;
};

const COLUMNS =
  "involved_id AS involvedId, repo_id AS repoId, kind, key, title, body, " +
  "author_id AS authorId, updated_at AS updatedAt";

type Item = Inbox.InvolvedAnswer["items"][number];

const itemOf = (r: InvolvedRow): Item => ({
  repoId: r.repoId,
  kind: r.kind,
  key: r.key,
  title: r.title,
  body: r.body,
  authorId: r.authorId,
  updatedAt: r.updatedAt,
});

/** Keep the item's snapshot unless the one held is newer. */
function keepInvolved(
  sql: SqlStorage,
  repoId: number,
  item: Inbox.Involved,
): void {
  const old = sql
    .exec<{ involvedId: number; updatedAt: number }>(
      "SELECT involved_id AS involvedId, updated_at AS updatedAt FROM involved WHERE repo_id = ? AND kind = ? AND key = ?",
      repoId,
      item.kind,
      item.key,
    )
    .toArray()[0];
  if (old !== undefined && old.updatedAt > item.updatedAt) return;
  const id = sql
    .exec<{ involvedId: number }>(
      "INSERT INTO involved (repo_id, kind, key, title, body, author_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (repo_id, kind, key) DO UPDATE SET title = excluded.title, body = excluded.body, " +
        "author_id = excluded.author_id, updated_at = excluded.updated_at RETURNING involved_id AS involvedId",
      repoId,
      item.kind,
      item.key,
      item.title,
      item.body,
      item.authorId,
      item.updatedAt,
    )
    .one().involvedId;
  // No RETURNING on the index: SQLite refuses it on a DELETE from a virtual table (FTS5).
  sql.exec("DELETE FROM involved_fts WHERE rowid = ?", id);
  sql.exec(
    "INSERT INTO involved_fts (rowid, title, body) VALUES (?, ?, ?)",
    id,
    item.title,
    item.body,
  );
}

/** The query's words, each quoted, so FTS5's syntax in them is only text. Empty: every item. */
function ftsQuery(q: string): string {
  return q
    .split(/\s+/)
    .filter((w) => w !== "")
    .slice(0, 16)
    .map((w) => '"' + w.replace(/"/g, '""') + '"')
    .join(" ");
}

/** Items matching every word of `q`, newest first: a page at `offset`. */
function searchInvolved(
  sql: SqlStorage,
  q: string,
  offset: number,
  limit: number,
): Item[] {
  const match = ftsQuery(q);
  const rows =
    match === ""
      ? sql.exec<InvolvedRow>(
          "SELECT " +
            COLUMNS +
            " FROM involved ORDER BY updated_at DESC, involved_id DESC LIMIT ? OFFSET ?",
          limit,
          offset,
        )
      : sql.exec<InvolvedRow>(
          "SELECT " +
            COLUMNS +
            " FROM involved WHERE involved_id IN (SELECT rowid FROM involved_fts WHERE involved_fts MATCH ?) " +
            "ORDER BY updated_at DESC, involved_id DESC LIMIT ? OFFSET ?",
          match,
          limit,
          offset,
        );
  return rows.toArray().map(itemOf);
}

/**
 * Open work: the items the principal authored, by row id after `after` (an item keeps its row as it
 * changes, so a cursor stays put while retire hands items back).
 */
function openWork(
  sql: SqlStorage,
  accountId: number,
  after: number,
  limit: number,
): { readonly items: Item[]; readonly last: number | null } {
  const rows = sql
    .exec<InvolvedRow>(
      "SELECT " +
        COLUMNS +
        " FROM involved WHERE author_id = ? AND involved_id > ? AND kind IN ('issue', 'pull') " +
        "ORDER BY involved_id LIMIT ?",
      accountId,
      after,
      limit,
    )
    .toArray();
  return { items: rows.map(itemOf), last: rows.at(-1)?.involvedId ?? null };
}

export {
  involvedMigrations as migrations,
  keepInvolved as keep,
  openWork,
  searchInvolved as search,
};
