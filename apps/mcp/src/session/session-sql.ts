// The session aspect's table (migrations/session): the session row. view_binding is no longer
// written or read; nothing else is in it. Only
// this module writes them. Each statement is one exec, so nothing interleaves inside it.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/session/0001-session.sql";
import * as Session from "./session.ts";

const sessionMigrations: readonly Migration[] = [
  { aspect: "session", version: 1, name: "session", sql: migration0001 },
];

const SESSION_COLUMNS =
  "session_id AS sessionId, principal_id AS principalId, kind, client_name AS clientName, " +
  "draws_views AS drawsViews, created_at AS createdAt, last_seen AS lastSeen";

/** The session's row; undefined before construction (no table yet, or no row). */
function selectSession(sql: SqlStorage): Session.Val | undefined {
  let row: Session.Row | undefined;
  try {
    row = sql
      .exec<Session.Row>("SELECT " + SESSION_COLUMNS + " FROM session LIMIT 1")
      .toArray()[0];
  } catch {
    return undefined;
  }
  return row === undefined ? undefined : Session.fromRow(row);
}

function insertSession(
  sql: SqlStorage,
  def: Session.Def & Partial<Session.Val>,
  now: number,
): Session.Val {
  return Session.fromRow(
    sql
      .exec<Session.Row>(
        "INSERT INTO session (session_id, principal_id, kind, client_name, draws_views, " +
          "created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING " +
          SESSION_COLUMNS,
        def.sessionId,
        def.principalId,
        def.kind,
        def.clientName,
        def.drawsViews ? 1 : 0,
        def.createdAt ?? now,
        def.lastSeen ?? now,
      )
      .one(),
  );
}

/** Mark the session used at `now`. */
function touchSession(
  sql: SqlStorage,
  ref: Session.Ref,
  now: number,
): Session.Val {
  return Session.fromRow(
    sql
      .exec<Session.Row>(
        "UPDATE session SET last_seen = ? WHERE session_id = ? RETURNING " +
          SESSION_COLUMNS,
        now,
        ref.sessionId,
      )
      .one(),
  );
}

export {
  sessionMigrations as migrations,
  selectSession as select,
  insertSession as insert,
  touchSession as touch,
};
