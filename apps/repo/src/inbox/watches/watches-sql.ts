// The watches aspect's table: the principal's copy of its watches, so its list is one local read
// and a watch's ring can name its globs. The repository's stream writes it (inbox/watch-put and
// inbox/watch-delete, stream-ops.ts); slots calls `rang`. A watch is named by its repository and id.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/watches/0001-watches.sql";
import migration0002 from "../../../migrations/watches/0002-by-repo.sql";
import migration0003 from "../../../migrations/watches/0003-once.sql";
import type { Migration } from "@githost/lib/migrate";
import { isStrs } from "../../tenant/tenant-parse.ts";
import { parseText } from "../inbox-json.ts";
import type * as Inbox from "../inbox.ts";

const watchesMigrations: readonly Migration[] = [
  { aspect: "watches", version: 1, name: "watches", sql: migration0001 },
  { aspect: "watches", version: 2, name: "by-repo", sql: migration0002 },
  { aspect: "watches", version: 3, name: "once", sql: migration0003 },
];

type WatchRow = {
  readonly watchId: string;
  readonly repoId: number;
  readonly ref: string | null;
  readonly paths: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastRangAt: number | null;
  readonly thing: string | null;
  readonly why: string | null;
  readonly expiresAt: number | null;
};

const COLUMNS =
  "watch_id AS watchId, repo_id AS repoId, ref, paths, created_at AS createdAt, " +
  "updated_at AS updatedAt, last_rang_at AS lastRangAt, thing, why, expires_at AS expiresAt";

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
    ...(r.thing === null || r.why === null || r.expiresAt === null
      ? {}
      : { once: { thing: r.thing, why: r.why, expiresAt: r.expiresAt } }),
  };
}

function selectWatch(
  sql: SqlStorage,
  ref: Inbox.WatchCopyRef,
): Inbox.Watch | undefined {
  const r = sql
    .exec<WatchRow>(
      "SELECT " + COLUMNS + " FROM watches WHERE repo_id = ? AND watch_id = ?",
      ref.repoId,
      ref.watchId,
    )
    .toArray()[0];
  return r === undefined ? undefined : watchOf(r);
}

/** Create or change a watch; it keeps when it was made and when it last rang. */
function putWatch(
  sql: SqlStorage,
  w: Inbox.WatchCopy,
  now: number,
): Inbox.Watch {
  return watchOf(
    sql
      .exec<WatchRow>(
        "INSERT INTO watches (repo_id, watch_id, ref, paths, created_at, updated_at, thing, why, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (repo_id, watch_id) DO UPDATE SET ref = excluded.ref, " +
          "paths = excluded.paths, updated_at = excluded.updated_at, thing = excluded.thing, " +
          "why = excluded.why, expires_at = excluded.expires_at RETURNING " +
          COLUMNS,
        w.repoId,
        w.watchId,
        w.ref,
        JSON.stringify(w.paths),
        now,
        now,
        w.once?.thing ?? null,
        w.once?.why ?? null,
        w.once?.expiresAt ?? null,
      )
      .one(),
  );
}

/** Remove a watch; its thread stays, as a notification already sent. */
function deleteWatch(sql: SqlStorage, ref: Inbox.WatchCopyRef): void {
  sql
    .exec(
      "DELETE FROM watches WHERE repo_id = ? AND watch_id = ? RETURNING watch_id",
      ref.repoId,
      ref.watchId,
    )
    .toArray();
}

/** A page by (repository, id), after `after` (null: from the start; cursorOf reads the wire's). */
function listWatches(
  sql: SqlStorage,
  after: Inbox.WatchCopyRef | null,
  limit: number,
  skip = 0,
): Inbox.Watch[] {
  return sql
    .exec<WatchRow>(
      "SELECT " +
        COLUMNS +
        " FROM watches WHERE (repo_id, watch_id) > (?, ?) ORDER BY repo_id, watch_id LIMIT ? OFFSET ?",
      after?.repoId ?? -1,
      after?.watchId ?? "",
      limit,
      skip,
    )
    .toArray()
    .map(watchOf);
}

/** A `<repoId>:<watchId>` cursor as cursorAfter wrote it; undefined when it isn't one. */
function cursorOf(cursor: string): Inbox.WatchCopyRef | undefined {
  const m = /^(\d{1,15}):(.+)$/.exec(cursor);
  if (m === null) return undefined;
  const repoId = Number(m[1]);
  const watchId = m[2] ?? "";
  return Number.isSafeInteger(repoId) && watchId !== ""
    ? { repoId, watchId }
    : undefined;
}

/** The cursor that follows `w` in listWatches. */
const cursorAfter = (w: Inbox.WatchCopyRef): string =>
  String(w.repoId) + ":" + w.watchId;

/** The watch rang at `at`. */
function rangWatch(sql: SqlStorage, ref: Inbox.WatchCopyRef, at: number): void {
  sql
    .exec(
      "UPDATE watches SET last_rang_at = ? WHERE repo_id = ? AND watch_id = ? RETURNING watch_id",
      at,
      ref.repoId,
      ref.watchId,
    )
    .toArray();
}

export {
  cursorAfter,
  cursorOf,
  deleteWatch as delete,
  listWatches as list,
  putWatch as put,
  rangWatch as rang,
  selectWatch as select,
  watchesMigrations as migrations,
};
