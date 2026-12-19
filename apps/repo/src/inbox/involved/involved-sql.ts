// The involved aspect's tables: involvement search's snapshots (what an item is called, never its text) and their full-text index. Only this
// module writes them. A snapshot older than the one held is ignored.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/involved/0001-involved.sql";
import migration0002 from "../../../migrations/involved/0002-excerpt.sql";
import migration0003 from "../../../migrations/involved/0003-titles.sql";
import migration0004 from "../../../migrations/involved/0004-fts-pgsz.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Inbox from "../inbox.ts";

const involvedMigrations: readonly Migration[] = [
  { aspect: "involved", version: 1, name: "involved", sql: migration0001 },
  { aspect: "involved", version: 2, name: "excerpt", sql: migration0002 },
  { aspect: "involved", version: 3, name: "titles", sql: migration0003 },
  { aspect: "involved", version: 4, name: "fts-pgsz", sql: migration0004 },
];

/** Items a search or open-work list reaches at most, past which it says no next (as GitHub's search). */
const REACH = 1_000;

type InvolvedRow = {
  readonly involvedId: number;
  readonly repoId: number;
  readonly kind: Inbox.Involved["kind"];
  readonly key: string;
  readonly title: string;
  readonly authorId: number | null;
  readonly updatedAt: number;
};

const COLUMNS =
  "involved_id AS involvedId, repo_id AS repoId, kind, key, title, " +
  "author_id AS authorId, updated_at AS updatedAt";

type Item = Inbox.InvolvedAnswer["items"][number];

const itemOf = (r: InvolvedRow): Item => ({
  repoId: r.repoId,
  kind: r.kind,
  key: r.key,
  title: r.title,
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
      "INSERT INTO involved (repo_id, kind, key, title, author_id, updated_at) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (repo_id, kind, key) DO UPDATE SET title = excluded.title, " +
        "author_id = excluded.author_id, updated_at = excluded.updated_at " +
        "RETURNING involved_id AS involvedId",
      repoId,
      item.kind,
      item.key,
      item.title,
      item.authorId,
      item.updatedAt,
    )
    .one().involvedId;
  // No RETURNING on the index: SQLite refuses it on a DELETE from a virtual table (FTS5).
  sql.exec("DELETE FROM involved_fts WHERE rowid = ?", id);
  sql.exec(
    "INSERT INTO involved_fts (rowid, title) VALUES (?, ?)",
    id,
    item.title,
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
 * Open work: the issues and pull requests the principal is involved in (its own Inbox holds no other),
 * by row id after `after`: authored, assigned or asked to review alike, since an assignment isn't
 * authorship. Retire reads it for the repositories to hand back in; the snapshot keeps no state, so
 * a closed one's repository is visited too, and hands back nothing. An item keeps its row as it
 * changes, so a cursor stays put while retire hands items back.
 */
function openWork(
  sql: SqlStorage,
  after: number,
  limit: number,
): { readonly items: Item[]; readonly last: number | null } {
  const rows = sql
    .exec<InvolvedRow>(
      "SELECT " +
        COLUMNS +
        " FROM involved WHERE involved_id > ? AND kind IN ('issue', 'pull') " +
        "ORDER BY involved_id LIMIT ?",
      after,
      limit,
    )
    .toArray();
  return { items: rows.map(itemOf), last: rows.at(-1)?.involvedId ?? null };
}

/**
 * Retention's page: delete at most `limit` items last updated before `before`, oldest first, the
 * index's rows before the items they name. Returns how many went.
 */
function pruneInvolved(sql: SqlStorage, before: number, limit: number): number {
  const ids = sql
    .exec<{ readonly involvedId: number }>(
      "SELECT involved_id AS involvedId FROM involved WHERE updated_at < ? " +
        "ORDER BY updated_at, involved_id LIMIT ?",
      before,
      limit,
    )
    .toArray()
    .map((r) => r.involvedId);
  if (ids.length === 0) return 0;
  const list = JSON.stringify(ids);
  sql.exec(
    "DELETE FROM involved_fts WHERE rowid IN (SELECT value FROM json_each(?))",
    list,
  );
  return sql
    .exec<{ readonly involvedId: number }>(
      "DELETE FROM involved WHERE involved_id IN (SELECT value FROM json_each(?)) " +
        "RETURNING involved_id AS involvedId",
      list,
    )
    .toArray().length;
}

/** When the oldest item was last updated; null with none. */
function oldestInvolved(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ readonly updatedAt: number }>(
        "SELECT updated_at AS updatedAt FROM involved ORDER BY updated_at LIMIT 1",
      )
      .toArray()[0]?.updatedAt ?? null
  );
}

export {
  REACH,
  involvedMigrations as migrations,
  oldestInvolved as oldest,
  pruneInvolved as prune,
  keepInvolved as keep,
  openWork,
  searchInvolved as search,
};
