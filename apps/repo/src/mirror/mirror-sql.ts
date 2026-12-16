// The mirror aspect's table (migrations/mirror): where this repository is mirrored, one row.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { MirrorResult } from "@githost/engine/contract";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/mirror/0001-mirror.sql";
import type * as Mirror from "./mirror.ts";

const mirrorMigrations: readonly Migration[] = [
  { aspect: "mirror", version: 1, name: "mirror", sql: migration0001 },
];

/** The row, as the ops read it. */
interface Val {
  readonly remote: Mirror.Remote;
  readonly keyName: string;
  readonly setBy: number;
  readonly setAt: number;
  readonly dueAt: number | null;
  readonly lastPush: Mirror.LastPush | null;
}

type Row = {
  host: string;
  path: string;
  key_name: string;
  set_by: number;
  set_at: number;
  due_at: number | null;
  last_at: number | null;
  last_sha: string | null;
  last_ok: number | null;
  last_bytes: number | null;
  last_ms: number | null;
  last_error: string | null;
  last_refs: string | null;
};

/** Our own JSON, written by recordPush: read back as written. */
const listOf = <T>(text: string | null): T[] => {
  if (text === null) return [];
  const v: unknown = JSON.parse(text);
  return Array.isArray(v) ? (v as T[]) : [];
};

function select(sql: SqlStorage): Val | undefined {
  const row = sql
    .exec<Row>(
      "SELECT host, path, key_name, set_by, set_at, due_at, last_at, last_sha, last_ok, last_bytes, last_ms, last_error, last_refs FROM mirror WHERE id = 1",
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  return {
    remote: { host: row.host, path: row.path },
    keyName: row.key_name,
    setBy: row.set_by,
    setAt: row.set_at,
    dueAt: row.due_at,
    lastPush:
      row.last_at === null
        ? null
        : {
            at: row.last_at,
            sha: row.last_sha,
            ok: row.last_ok === 1,
            bytes: row.last_bytes,
            ms: row.last_ms,
            error: row.last_error,
            refs: listOf<MirrorResult["refs"][number]>(row.last_refs),
          },
  };
}

/** Set up, or set again: a new remote or key starts over, with no last push. → whether it's new. */
function put(
  sql: SqlStorage,
  remote: Mirror.Remote,
  keyName: string,
  setBy: number,
  now: number,
): boolean {
  const before = select(sql);
  const same =
    before !== undefined &&
    before.remote.host === remote.host &&
    before.remote.path === remote.path;
  sql.exec(
    "INSERT INTO mirror (id, host, path, key_name, set_by, set_at) VALUES (1, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (id) DO UPDATE SET host = excluded.host, path = excluded.path, key_name = excluded.key_name, " +
      "set_by = excluded.set_by, set_at = excluded.set_at",
    remote.host,
    remote.path,
    keyName,
    setBy,
    now,
  );
  if (!same)
    sql.exec(
      "UPDATE mirror SET last_at = NULL, last_sha = NULL, last_ok = NULL, last_bytes = NULL, last_ms = NULL, last_error = NULL, last_refs = NULL WHERE id = 1",
    );
  return before === undefined;
}

/** No mirror any more. → whether there was one. */
function remove(sql: SqlStorage): boolean {
  return (
    sql.exec("DELETE FROM mirror WHERE id = 1 RETURNING id").toArray().length >
    0
  );
}

/** A push wanted by `at`, unless one is wanted sooner. → the time it's wanted by, or undefined with no mirror. */
function want(sql: SqlStorage, at: number): number | undefined {
  const row = sql
    .exec<{ due_at: number }>(
      "UPDATE mirror SET due_at = MIN(COALESCE(due_at, ?), ?) WHERE id = 1 RETURNING due_at",
      at,
      at,
    )
    .toArray()[0];
  return row?.due_at;
}

/** The wanted push taken (its job starts). */
function clearDue(sql: SqlStorage): void {
  sql.exec("UPDATE mirror SET due_at = NULL WHERE id = 1");
}

/** A push's end: what it did, or why it didn't. */
function recordPush(sql: SqlStorage, push: Mirror.LastPush): void {
  sql.exec(
    "UPDATE mirror SET last_at = ?, last_sha = ?, last_ok = ?, last_bytes = ?, last_ms = ?, last_error = ?, last_refs = ? WHERE id = 1",
    push.at,
    push.sha,
    push.ok ? 1 : 0,
    push.bytes,
    push.ms,
    push.error,
    JSON.stringify(push.refs),
  );
}

export type { Val };
export {
  clearDue,
  mirrorMigrations as migrations,
  put,
  recordPush,
  remove,
  select,
  want,
};
