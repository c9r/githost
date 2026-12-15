// The notice aspect's DO SQL (migrations/notice/0001-initial.sql): a payer's notices, newest
// first, at most MAX_NOTICES kept.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/notice/0001-initial.sql";

/** The notice aspect's migrations, spread into the Domain's list. Append only. */
const noticeMigrations: readonly Migration[] = [
  { aspect: "notice", version: 1, name: "initial", sql: migration0001 },
];

/** Most notices an account keeps; older ones are pruned as new ones come. */
const MAX_NOTICES = 100;

const NOTICE_COLUMNS = "noticeKey, title, url, at";

type NoticeRow = {
  readonly noticeKey: string;
  readonly title: string;
  readonly url: string | null;
  readonly at: number;
};

/** Record a notice, unless its key is here already: true when it's new. */
function insertNotice(sql: SqlStorage, row: NoticeRow): boolean {
  const made = sql
    .exec<NoticeRow>(
      "INSERT INTO Notice (" +
        NOTICE_COLUMNS +
        ") VALUES (?, ?, ?, ?) ON CONFLICT (noticeKey) DO NOTHING RETURNING " +
        NOTICE_COLUMNS,
      row.noticeKey,
      row.title,
      row.url,
      row.at,
    )
    .toArray();
  return made.length > 0;
}

/** One notice, by its key. */
function selectNotice(sql: SqlStorage, key: string): NoticeRow | undefined {
  return sql
    .exec<NoticeRow>(
      "SELECT " + NOTICE_COLUMNS + " FROM Notice WHERE noticeKey = ?",
      key,
    )
    .toArray()[0];
}

/** Drop what's past the newest MAX_NOTICES. */
function pruneNotices(sql: SqlStorage): void {
  sql
    .exec(
      "DELETE FROM Notice WHERE noticeKey IN (SELECT noticeKey FROM Notice ORDER BY at DESC, noticeKey DESC " +
        "LIMIT -1 OFFSET ?) RETURNING noticeKey",
      MAX_NOTICES,
    )
    .toArray();
}

/** Notices before `before` (ms; null: from the newest), newest first, at most `limit`. */
function selectNotices(
  sql: SqlStorage,
  before: number | null,
  limit: number,
): NoticeRow[] {
  return sql
    .exec<NoticeRow>(
      "SELECT " +
        NOTICE_COLUMNS +
        " FROM Notice WHERE at < ? ORDER BY at DESC, noticeKey DESC LIMIT ?",
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray();
}

export type { NoticeRow as Row };
export {
  MAX_NOTICES,
  insertNotice,
  noticeMigrations as migrations,
  pruneNotices,
  selectNotice,
  selectNotices,
};
