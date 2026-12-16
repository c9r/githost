// The caps aspect's DO SQL: Cap (what's in force where it isn't the default) and CapChange (every
// change, kept). Every statement is by the account's key or its index.

import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/caps/0001-initial.sql";
import type { Migration } from "@githost/lib/migrate";
import * as Caps from "./caps.ts";

/** The caps aspect's migrations, spread into the Domain's list. Append only. */
const capsMigrations: readonly Migration[] = [
  { aspect: "caps", version: 1, name: "initial", sql: migration0001 },
];

const CHANGE_COLUMNS = "name, cap, byId, byLogin, reason, at";

/** The account's own caps, where they aren't the default. */
function selectCaps(
  sql: SqlStorage,
  accountId: number,
): Map<Caps.Name, number> {
  const out = new Map<Caps.Name, number>();
  for (const row of sql
    .exec<{
      name: string;
      cap: number;
    }>("SELECT name, cap FROM Cap WHERE accountId = ?", accountId)
    .toArray())
    if (Caps.isCapName(row.name)) out.set(row.name, row.cap);
  return out;
}

/** One cap in force: its own, or undefined for the default. */
function selectCap(
  sql: SqlStorage,
  accountId: number,
  name: Caps.Name,
): number | undefined {
  return sql
    .exec<{
      cap: number;
    }>("SELECT cap FROM Cap WHERE accountId = ? AND name = ?", accountId, name)
    .toArray()[0]?.cap;
}

/** The latest changes, newest first. */
function selectChanges(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): Caps.Change[] {
  return sql
    .exec<{
      name: string;
      cap: number | null;
      byId: number;
      byLogin: string;
      reason: string | null;
      at: number;
    }>(
      "SELECT " +
        CHANGE_COLUMNS +
        " FROM CapChange WHERE accountId = ? ORDER BY at DESC, rowid DESC LIMIT ?",
      accountId,
      limit,
    )
    .toArray()
    .flatMap((row) =>
      Caps.isCapName(row.name) ? [{ ...row, name: row.name }] : [],
    );
}

/** The latest change to one cap; undefined when it was never changed. */
function selectLastChange(
  sql: SqlStorage,
  accountId: number,
  name: Caps.Name,
): Caps.Change | undefined {
  const row = sql
    .exec<{
      cap: number | null;
      byId: number;
      byLogin: string;
      reason: string | null;
      at: number;
    }>(
      "SELECT cap, byId, byLogin, reason, at FROM CapChange " +
        "WHERE accountId = ? AND name = ? ORDER BY at DESC, rowid DESC LIMIT 1",
      accountId,
      name,
    )
    .toArray()[0];
  return row === undefined ? undefined : { ...row, name };
}

/** Set one cap (null: back to the default) and keep the change. */
function insertChange(
  sql: SqlStorage,
  accountId: number,
  change: Caps.Change,
): Caps.Change {
  if (change.cap === null)
    sql
      .exec(
        "DELETE FROM Cap WHERE accountId = ? AND name = ? RETURNING name",
        accountId,
        change.name,
      )
      .toArray();
  else
    sql
      .exec(
        "INSERT INTO Cap (accountId, name, cap) VALUES (?, ?, ?) " +
          "ON CONFLICT (accountId, name) DO UPDATE SET cap = excluded.cap RETURNING name",
        accountId,
        change.name,
        change.cap,
      )
      .toArray();
  sql
    .exec(
      "INSERT INTO CapChange (accountId, " +
        CHANGE_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING name",
      accountId,
      change.name,
      change.cap,
      change.byId,
      change.byLogin,
      change.reason,
      change.at,
    )
    .toArray();
  return change;
}

export {
  capsMigrations as migrations,
  insertChange,
  selectCap,
  selectLastChange,
  selectCaps,
  selectChanges,
};
