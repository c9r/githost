// The session aspect's tables (migrations/session): the session row and its view bindings. Only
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

const BINDING_COLUMNS =
  "session_id AS sessionId, binding_id AS bindingId, use, payload, " +
  "expires_at AS expiresAt, created_at AS createdAt";

/** The binding row as SQL types it: `use` is checked on the way in, so it reads back as written. */
type BindingRow = {
  readonly sessionId: string;
  readonly bindingId: string;
  readonly use: Session.BindingUse;
  readonly payload: string;
  readonly expiresAt: number;
  readonly createdAt: number;
};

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

function upsertBinding(
  sql: SqlStorage,
  ref: Session.BindingRef,
  put: Session.BindingPut,
  now: number,
): Session.BindingVal {
  return sql
    .exec<BindingRow>(
      "INSERT INTO view_binding (session_id, binding_id, use, payload, expires_at, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (session_id, binding_id) DO UPDATE SET " +
        "use = excluded.use, payload = excluded.payload, expires_at = excluded.expires_at " +
        "RETURNING " +
        BINDING_COLUMNS,
      ref.sessionId,
      ref.bindingId,
      put.use,
      put.payload,
      put.expiresAt,
      now,
    )
    .one();
}

/** A binding still good at `now`; undefined when absent or expired. */
function selectBinding(
  sql: SqlStorage,
  ref: Session.BindingRef,
  now: number,
): Session.BindingVal | undefined {
  return sql
    .exec<BindingRow>(
      "SELECT " +
        BINDING_COLUMNS +
        " FROM view_binding WHERE session_id = ? AND binding_id = ? AND expires_at > ?",
      ref.sessionId,
      ref.bindingId,
      now,
    )
    .toArray()[0];
}

/** Delete at most `limit` bindings expired at `now`; how many went. */
function deleteExpiredBindings(
  sql: SqlStorage,
  now: number,
  limit: number,
): number {
  return sql
    .exec<{ readonly bindingId: string }>(
      "DELETE FROM view_binding WHERE rowid IN (SELECT rowid FROM view_binding " +
        "WHERE expires_at <= ? LIMIT ?) RETURNING binding_id AS bindingId",
      now,
      limit,
    )
    .toArray().length;
}

/** The earliest binding expiry still ahead, for the alarm; undefined when none is left. */
function nextBindingExpiry(sql: SqlStorage): number | undefined {
  return (
    sql
      .exec<{ readonly at: number | null }>(
        "SELECT MIN(expires_at) AS at FROM view_binding",
      )
      .one().at ?? undefined
  );
}

export {
  sessionMigrations as migrations,
  selectSession as select,
  insertSession as insert,
  touchSession as touch,
  upsertBinding as putBinding,
  selectBinding as binding,
  deleteExpiredBindings as sweepBindings,
  nextBindingExpiry,
};
