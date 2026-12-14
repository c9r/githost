// The Inbox's mutes in DO SQL (backend-sql).
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/inbox-domain/mutes/0001-initial.sql";
import type { Migration } from "../../migrate";
import type * as Mute from "./mutes";

const muteMigrations: readonly Migration[] = [
  { aspect: "mutes", version: 1, name: "initial", sql: migration0001 },
];

const MUTE_COLUMNS = "accountId, kind, target, repo, label, createdAt";

/** One mute, or undefined. */
function selectMute(sql: SqlStorage, ref: Mute.Ref): Mute.Val | undefined {
  const cursor = sql.exec<Mute.Row>(
    "SELECT " +
      MUTE_COLUMNS +
      " FROM mutes WHERE accountId = ? AND kind = ? AND target = ?",
    ref.accountId,
    ref.kind,
    ref.target,
  );
  return cursor.toArray()[0];
}

/**
 * Mute, and return the mute as it stands: muting again keeps the first one, its time and label.
 * The conflict's update changes nothing; it's there so RETURNING answers a replay with the row
 * already there rather than with nothing (lead's review of Tenant piece 1, point 3).
 */
function insertMute(
  sql: SqlStorage,
  params: Mute.Def & Partial<Mute.Val>,
): Mute.Val {
  const cursor = sql.exec<Mute.Row>(
    "INSERT INTO mutes (" +
      MUTE_COLUMNS +
      ") VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (accountId, kind, target) DO UPDATE SET kind = excluded.kind " +
      "RETURNING " +
      MUTE_COLUMNS,
    params.accountId,
    params.kind,
    params.target,
    params.repo,
    params.label,
    params.createdAt ?? Date.now(),
  );
  return cursor.one();
}

/** Unmute: the mute removed, or undefined when there was none. */
function deleteMute(sql: SqlStorage, ref: Mute.Ref): Mute.Val | undefined {
  const cursor = sql.exec<Mute.Row>(
    "DELETE FROM mutes WHERE accountId = ? AND kind = ? AND target = ? " +
      "RETURNING " +
      MUTE_COLUMNS,
    ref.accountId,
    ref.kind,
    ref.target,
  );
  return cursor.toArray()[0];
}

/** A page of mutes, newest first, after `after` (the start when undefined). */
function listMutes(
  sql: SqlStorage,
  accountId: number,
  after: Mute.Cursor | undefined,
  limit: number,
): Mute.Val[] {
  if (after === undefined)
    return sql
      .exec<Mute.Row>(
        "SELECT " +
          MUTE_COLUMNS +
          " FROM mutes WHERE accountId = ? " +
          "ORDER BY createdAt DESC, kind, target LIMIT ?",
        accountId,
        limit,
      )
      .toArray();
  return sql
    .exec<Mute.Row>(
      "SELECT " +
        MUTE_COLUMNS +
        " FROM mutes WHERE accountId = ? AND (createdAt < ? OR (createdAt = ? AND " +
        "(kind > ? OR (kind = ? AND target > ?)))) " +
        "ORDER BY createdAt DESC, kind, target LIMIT ?",
      accountId,
      after.createdAt,
      after.createdAt,
      after.kind,
      after.kind,
      after.target,
      limit,
    )
    .toArray();
}

/** Whether a subject (by its thread key) or its repository is muted: one read by the primary key. */
function isMuted(
  sql: SqlStorage,
  accountId: number,
  key: string,
  repo: string,
): boolean {
  return (
    sql
      .exec(
        "SELECT kind FROM mutes WHERE accountId = ? AND " +
          "((kind = 'thread' AND target = ?) OR (kind = 'repo' AND target = ?)) LIMIT 1",
        accountId,
        key,
        repo.toLowerCase(),
      )
      .toArray().length > 0
  );
}

export {
  muteMigrations as migrations,
  selectMute as select,
  insertMute as insert,
  deleteMute as delete,
  listMutes as list,
  isMuted,
};
