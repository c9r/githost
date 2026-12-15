// The Network Domain's tables (migrations/network): pack_borrows and pack_orphans. Each statement
// touches the keys one call names (≤ MAX_LEDGER_KEYS), by primary key; nothing walks the network.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/network/0001-network.sql";
import { ownerOf } from "./network.ts";

const networkMigrations: readonly Migration[] = [
  { aspect: "network", version: 1, name: "network", sql: migration0001 },
];

/** `holder` borrows `keys`. A key it owns isn't a borrow, and is skipped. */
function borrow(
  sql: SqlStorage,
  holder: number,
  keys: readonly string[],
  now: number,
): void {
  for (const key of keys) {
    if (ownerOf(key) === holder) continue;
    sql.exec(
      "INSERT OR IGNORE INTO pack_borrows (key, holder, at) VALUES (?, ?, ?)",
      key,
      holder,
      now,
    );
  }
}

const borrowed = (sql: SqlStorage, key: string): boolean =>
  sql.exec("SELECT 1 FROM pack_borrows WHERE key = ? LIMIT 1", key).toArray()
    .length > 0;

/**
 * `holder` gives `keys` back; answers those no one holds any longer. Its own key (its prefix's) is
 * deletable when no one borrows it, else it's an orphan, kept for its borrowers. A borrowed key is
 * deletable when it was the last borrow of an orphan; while its owner holds it, the owner decides.
 */
function release(
  sql: SqlStorage,
  holder: number,
  keys: readonly string[],
  now: number,
): string[] {
  const deletable: string[] = [];
  for (const key of keys) {
    if (ownerOf(key) === holder) {
      if (borrowed(sql, key))
        sql.exec(
          "INSERT OR IGNORE INTO pack_orphans (key, at) VALUES (?, ?)",
          key,
          now,
        );
      else deletable.push(key);
      continue;
    }
    sql.exec(
      "DELETE FROM pack_borrows WHERE key = ? AND holder = ?",
      key,
      holder,
    );
    if (borrowed(sql, key)) continue;
    const orphan = sql
      .exec("DELETE FROM pack_orphans WHERE key = ? RETURNING key", key)
      .toArray();
    if (orphan.length > 0) deletable.push(key);
  }
  return deletable;
}

export { borrow, networkMigrations as migrations, release };
