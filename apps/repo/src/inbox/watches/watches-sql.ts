// The watches aspect's table: the principal's copy of its watches, so its list is one local read
// and a watch's ring can name its globs. Only this module writes it; slots calls `rang`.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/watches/0001-watches.sql";
import type { Migration } from "@githost/lib/migrate";
import { isStrs } from "../../tenant/tenant-parse.ts";
import { parseText } from "../inbox-json.ts";
import type * as Inbox from "../inbox.ts";

const watchesMigrations: readonly Migration[] = [
  { aspect: "watches", version: 1, name: "watches", sql: migration0001 },
];

type WatchRow = {
  readonly watchId: string;
  readonly repoId: number;
  readonly ref: string | null;
  readonly paths: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastRangAt: number | null;
};

const COLUMNS =
  "watch_id AS watchId, repo_id AS repoId, ref, paths, created_at AS createdAt, " +
  "updated_at AS updatedAt, last_rang_at AS lastRangAt";

function watchOf(r: WatchRow): Inbox.Watch {
  const paths = parseText(r.paths);
  return {
    watchId: r.watchId,
    repoId: r.repoId,
    ref: r.ref,
    paths: isStrs(paths) ? paths : [],
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    lastRangAt: r.lastRangAt,
  };
}

function selectWatch(
  sql: SqlStorage,
  watchId: string,
): Inbox.Watch | undefined {
  const r = sql
    .exec<WatchRow>(
      "SELECT " + COLUMNS + " FROM watches WHERE watch_id = ?",
      watchId,
    )
    .toArray()[0];
  return r === undefined ? undefined : watchOf(r);
}

/** Create or change a watch; it keeps when it was made and when it last rang. */
function putWatch(
  sql: SqlStorage,
  watchId: string,
  w: Inbox.WatchPut,
  now: number,
): Inbox.Watch {
  return watchOf(
    sql
      .exec<WatchRow>(
        "INSERT INTO watches (watch_id, repo_id, ref, paths, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (watch_id) DO UPDATE SET repo_id = excluded.repo_id, ref = excluded.ref, " +
          "paths = excluded.paths, updated_at = excluded.updated_at RETURNING " +
          COLUMNS,
        watchId,
        w.repoId,
        w.ref,
        JSON.stringify(w.paths),
        now,
        now,
      )
      .one(),
  );
}

/** Watches besides `watchId`: what a new one counts against. */
function countOthers(sql: SqlStorage, watchId: string): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM watches WHERE watch_id <> ?",
      watchId,
    )
    .one().n;
}

/** Remove a watch; its thread stays, as a notification already sent. */
function deleteWatch(sql: SqlStorage, watchId: string): void {
  sql
    .exec("DELETE FROM watches WHERE watch_id = ? RETURNING watch_id", watchId)
    .toArray();
}

/** A page by id, after `after`. */
function listWatches(
  sql: SqlStorage,
  after: string,
  limit: number,
): Inbox.Watch[] {
  return sql
    .exec<WatchRow>(
      "SELECT " +
        COLUMNS +
        " FROM watches WHERE watch_id > ? ORDER BY watch_id LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map(watchOf);
}

/** The watch rang at `at`. */
function rangWatch(sql: SqlStorage, watchId: string, at: number): void {
  sql
    .exec(
      "UPDATE watches SET last_rang_at = ? WHERE watch_id = ? RETURNING watch_id",
      at,
      watchId,
    )
    .toArray();
}

export {
  countOthers,
  deleteWatch as delete,
  listWatches as list,
  putWatch as put,
  rangWatch as rang,
  selectWatch as select,
  watchesMigrations as migrations,
};
