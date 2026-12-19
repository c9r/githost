// The asks aspect's table (asks): which of an agent's lines only people and agents outside asked for.
// Only this module writes it. A line with no row costs nothing here, which is every line of a person's
// and nearly every one of an agent's own.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/asks/0001-asks.sql";
import { isInt } from "../../tenant/tenant-parse.ts";
import { parseText } from "../inbox-json.ts";

const asksMigrations: readonly Migration[] = [
  { aspect: "asks", version: 1, name: "asks", sql: migration0001 },
];

interface Ask {
  readonly pending: readonly number[];
  readonly outside: number;
}

function selectAsk(sql: SqlStorage, key: string): Ask | undefined {
  const row = sql
    .exec<{ pending: string; outside: number }>(
      "SELECT pending, outside FROM asks WHERE key = ?",
      key,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  const ids = parseText(row.pending);
  return {
    pending: Array.isArray(ids) ? ids.filter((id) => isInt(id)) : [],
    outside: row.outside,
  };
}

function writePending(
  sql: SqlStorage,
  key: string,
  pending: readonly number[],
): void {
  sql
    .exec(
      "INSERT INTO asks (key, pending) VALUES (?, ?) " +
        "ON CONFLICT (key) DO UPDATE SET pending = excluded.pending RETURNING key",
      key,
      JSON.stringify(pending),
    )
    .toArray();
}

/** It settled and only others asked for it: it waits until its budget has been asked about. */
function hold(sql: SqlStorage, key: string): void {
  sql
    .exec(
      "UPDATE asks SET pending = '[]', outside = 1 WHERE key = ? RETURNING key",
      key,
    )
    .toArray();
}

/** Nothing on the line waits for a budget. */
function forget(sql: SqlStorage, key: string): void {
  sql.exec("DELETE FROM asks WHERE key = ? RETURNING key", key).toArray();
}

/** Lines whose slots went. */
function sweep(sql: SqlStorage): void {
  sql
    .exec(
      "DELETE FROM asks WHERE key NOT IN (SELECT key FROM slots) RETURNING key",
    )
    .toArray();
}

/** The question wasn't sent: it's asked again. */
function unask(sql: SqlStorage): void {
  sql
    .exec("UPDATE asks SET outside = 1 WHERE outside = 2 RETURNING key")
    .toArray();
}

/** A budget covers the agent: what others asked for wakes it as the rest does. */
function letIn(sql: SqlStorage): void {
  sql
    .exec("DELETE FROM asks WHERE outside > 0 AND pending = '[]' RETURNING key")
    .toArray();
  sql
    .exec("UPDATE asks SET outside = 0 WHERE outside > 0 RETURNING key")
    .toArray();
}

/** Whether a line only others asked for has yet to have its budget asked about: one index row. */
function anyToAsk(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM asks INDEXED BY asks_outside WHERE outside > 0 AND outside = 1 LIMIT 1",
      )
      .toArray().length > 0
  );
}

export type { Ask };
export {
  anyToAsk,
  asksMigrations as migrations,
  forget,
  hold,
  letIn,
  selectAsk as select,
  sweep,
  unask,
  writePending,
};
