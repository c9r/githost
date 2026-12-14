// Storage size warning (program projects/platform/notebooks/reads.md "Storage audit"). Each
// Durable Object's SQLite holds at most 10 GB. Every store that grows has an archive or split path
// with a trigger at 2 GB, so each SQLite-backed writer's alarm calls `warnIfLarge`: past 2 GB it logs
// a warning at most once a day, naming its largest tables, so a store's approach is seen long
// before the wall. Bounded and local: one size read, and past the threshold one probe per table.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";

/** The archive and split trigger (reads.md): warn from here. */
export const SIZE_WARN_BYTES = 2 * 1024 ** 3;
const DAY = 86_400_000;
/** The DO key-value entry holding when it last warned (no table, so no migration in any class). */
const WARNED = "storagewatch:warned_at";
const TOP = 5;

/**
 * The largest tables by approximate rows: MAX(rowid), one index probe each, since DO SQLite has no
 * dbstat to give bytes. Tables without a rowid are left out.
 */
export function largestTables(
  sql: SqlStorage,
  top = TOP,
): { table: string; rows: number }[] {
  const names = sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
    )
    .toArray()
    .map((r) => r.name);
  const out: { table: string; rows: number }[] = [];
  for (const table of names) {
    try {
      const n =
        sql
          .exec<{ n: number | null }>(
            `SELECT MAX(rowid) AS n FROM "${table.replace(/"/g, '""')}"`,
          )
          .one().n ?? 0;
      if (n > 0) out.push({ table, rows: n });
    } catch {
      // WITHOUT ROWID or virtual: not counted
    }
  }
  return out.sort((a, b) => b.rows - a.rows).slice(0, top);
}

/**
 * From a DO's alarm: if its SQLite is past SIZE_WARN_BYTES and it hasn't warned in the last day,
 * log a warning naming `who` and its largest tables. Returns the message, or null.
 */
export async function warnIfLarge(
  storage: DurableObjectStorage,
  who: string,
  now = Date.now(),
  limit = SIZE_WARN_BYTES,
): Promise<string | null> {
  const size = storage.sql.databaseSize;
  if (size < limit) return null;
  const last = (await storage.get<number>(WARNED)) ?? 0;
  if (now - last < DAY) return null;
  await storage.put(WARNED, now);
  const tables = largestTables(storage.sql)
    .map((t) => `${t.table} ≈${t.rows.toLocaleString("en-US")}`)
    .join(", ");
  const msg = `storage: ${who} holds ${(size / 1024 ** 3).toFixed(2)} GB of SQLite (warning at 2 GB; the cap is 10 GB; see docs/selfhost/retention.md). Largest tables by row count: ${tables !== "" ? tables : "none counted"}.`;
  console.warn(msg);
  return msg;
}
