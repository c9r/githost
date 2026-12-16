// The stop aspect's DO SQL (migrations/stop/0001-initial.sql), at an agent's own object.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/stop/0001-initial.sql";
import type * as Stop from "./stop.ts";

/** The stop aspect's migrations, spread into the Domain's list. Append only. */
const stopMigrations: readonly Migration[] = [
  { aspect: "stop", version: 1, name: "initial", sql: migration0001 },
];

type MarkRow = {
  at: number;
  byId: number;
  byLogin: string;
  rank: Stop.Rank;
};

/** The agent's stop, if one stands. */
function selectMark(sql: SqlStorage, accountId: number): Stop.Mark | undefined {
  const row = sql
    .exec<MarkRow>(
      "SELECT at, byId, byLogin, rank FROM StopMark WHERE accountId = ? AND lifted IS NULL",
      accountId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        at: row.at,
        by: { id: row.byId, login: row.byLogin, rank: row.rank },
      };
}

/** Set the agent's stop, over any it had. */
function putMark(sql: SqlStorage, accountId: number, mark: Stop.Mark): void {
  sql
    .exec(
      "INSERT INTO StopMark (accountId, at, byId, byLogin, rank, lifted) VALUES (?, ?, ?, ?, ?, NULL) " +
        "ON CONFLICT (accountId) DO UPDATE SET at = excluded.at, byId = excluded.byId, " +
        "byLogin = excluded.byLogin, rank = excluded.rank, lifted = NULL RETURNING accountId",
      accountId,
      mark.at,
      mark.by.id,
      mark.by.login,
      mark.by.rank,
    )
    .one();
}

/** Lift the stop that stands, for the session a start opens ('': for none). True when one stood. */
function liftMark(
  sql: SqlStorage,
  accountId: number,
  session: string,
): boolean {
  return (
    sql
      .exec(
        "UPDATE StopMark SET lifted = ? WHERE accountId = ? AND lifted IS NULL RETURNING accountId",
        session,
        accountId,
      )
      .toArray().length > 0
  );
}

/** Put back the stop this session's start lifted. False when it lifted none, or one came since. */
function restoreMark(
  sql: SqlStorage,
  accountId: number,
  session: string,
): boolean {
  return (
    sql
      .exec(
        "UPDATE StopMark SET lifted = NULL WHERE accountId = ? AND lifted = ? RETURNING accountId",
        accountId,
        session,
      )
      .toArray().length > 0
  );
}

export {
  stopMigrations as migrations,
  liftMark,
  putMark,
  restoreMark,
  selectMark,
};
