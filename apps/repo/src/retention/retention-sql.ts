// The repository's retention: when its next step is due, how far into the event log it
// has read, and the size last warned about. The rows it
// deletes belong to the aspects that own them, each through its own -sql module.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/repo-retention/0001-retention.sql";

const retentionMigrations: readonly Migration[] = [
  {
    aspect: "repo-retention",
    version: 1,
    name: "retention",
    sql: migration0001,
  },
];

/** How many of a database's tables a warning names. */
const LARGEST = 5;

/** When the next step is due; null when none is queued. */
function selectDue(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ readonly due: number | null }>(
        "SELECT due FROM repo_retention WHERE id = 1",
      )
      .toArray()[0]?.due ?? null
  );
}

function setDue(sql: SqlStorage, due: number | null): void {
  sql.exec(
    "INSERT INTO repo_retention (id, due) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET due = excluded.due",
    due,
  );
}

/** The last event a step read; 0 for none. */
function selectEventsRead(sql: SqlStorage): number {
  return (
    sql
      .exec<{ readonly seq: number }>(
        "SELECT events_read AS seq FROM repo_retention WHERE id = 1",
      )
      .toArray()[0]?.seq ?? 0
  );
}

function setEventsRead(sql: SqlStorage, seq: number): void {
  sql.exec(
    "INSERT INTO repo_retention (id, events_read) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET events_read = excluded.events_read",
    seq,
  );
}

/** The size the database was last warned about, in bytes; 0 for never. */
function selectWarned(sql: SqlStorage): number {
  return (
    sql
      .exec<{ readonly bytes: number }>(
        "SELECT warned_bytes AS bytes FROM repo_retention WHERE id = 1",
      )
      .toArray()[0]?.bytes ?? 0
  );
}

function setWarned(sql: SqlStorage, bytes: number): void {
  sql.exec(
    "INSERT INTO repo_retention (id, warned_bytes) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET warned_bytes = excluded.warned_bytes",
    bytes,
  );
}

/**
 * The tables with the most rows, by highest rowid: one index probe each, since an object's SQLite
 * doesn't offer bytes by table. A table without rowids isn't counted.
 */
function selectLargest(
  sql: SqlStorage,
): { readonly table: string; readonly rows: number }[] {
  const tables = sql
    .exec<{ readonly name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%WITHOUT ROWID%' " +
        "AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'",
    )
    .toArray();
  return tables
    .map(({ name }) => ({
      table: name,
      rows:
        sql
          .exec<{ readonly n: number | null }>(
            `SELECT MAX(rowid) AS n FROM "${name}"`,
          )
          .one().n ?? 0,
    }))
    .sort((a, b) => b.rows - a.rows)
    .slice(0, LARGEST);
}

export {
  retentionMigrations as migrations,
  selectDue,
  selectEventsRead,
  selectLargest,
  selectWarned,
  setDue,
  setEventsRead,
  setWarned,
};
