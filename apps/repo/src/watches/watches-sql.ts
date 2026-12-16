// The watches aspect's tables (migrations/watches-repo): watches and their glob index, the updates
// waiting to ring, versions and marks. Every read here is bounded: a watch has ≤ WATCH_GLOBS globs,
// a repository ≤ REPO_GLOBS, and a ring page ≤ RING_PAGE watches.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/watches-repo/0001-watches.sql";
import migration0002 from "../../migrations/watches-repo/0002-once.sql";
import type * as Repo from "../repo/repo.ts";
import * as Watches from "./watches.ts";
import { prefixOf as prefixOfGlob } from "./watches-glob.ts";

const watchesMigrations: readonly Migration[] = [
  { aspect: "watches", version: 1, name: "watches", sql: migration0001 },
  { aspect: "watches", version: 2, name: "once", sql: migration0002 },
];

const VERSIONS_TABLE = "watches_versions";

type WatchRow = {
  readonly accountId: number;
  readonly watchId: string;
  readonly ref: string;
  readonly paths: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly thing: string | null;
  readonly why: string | null;
  readonly expiresAt: number | null;
};

const COLUMNS =
  "account_id AS accountId, watch_id AS watchId, ref, paths, created_at AS createdAt, " +
  "updated_at AS updatedAt, thing, why, expires_at AS expiresAt";

/** What an account waits on, and what a repository holds, with its paths: a list's bound. */
const LIST_MAX = Watches.REPO_GLOBS + Watches.ONCE_EACH;

/** A JSON list of strings this module wrote; [] if it doesn't read as one. */
function strings(json: string): string[] {
  const v: unknown = JSON.parse(json);
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

function onceOf(r: WatchRow): Watches.Once | undefined {
  return r.thing === null || r.why === null || r.expiresAt === null
    ? undefined
    : {
        // Written by putWatch from a typed Thing.
        thing: r.thing as Watches.Thing,
        why: r.why,
        expiresAt: r.expiresAt,
      };
}

function watchOf(r: WatchRow): Watches.Val {
  const once = onceOf(r);
  return {
    accountId: r.accountId,
    watchId: r.watchId,
    ref: r.ref === "" ? null : r.ref,
    paths: strings(r.paths),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    ...(once === undefined ? {} : { once }),
  };
}

function selectWatch(
  sql: SqlStorage,
  ref: Watches.Ref,
): Watches.Val | undefined {
  const r = sql
    .exec<WatchRow>(
      "SELECT " +
        COLUMNS +
        " FROM watches WHERE account_id = ? AND watch_id = ?",
      ref.accountId,
      ref.watchId,
    )
    .toArray()[0];
  return r === undefined ? undefined : watchOf(r);
}

/** One account's watches here, by id (≤ LIST_MAX). */
function selectWatchesOf(
  sql: SqlStorage,
  accountId: Repo.AccountId,
): Watches.Val[] {
  return sql
    .exec<WatchRow>(
      "SELECT " +
        COLUMNS +
        " FROM watches WHERE account_id = ? ORDER BY watch_id LIMIT ?",
      accountId,
      LIST_MAX,
    )
    .toArray()
    .map(watchOf);
}

/** Every watch here, as refs: one read, for the purge (≤ REPO_GLOBS on paths, ≤ ONCE_REPO on a thing). */
function selectAllWatchRefs(sql: SqlStorage): Watches.Ref[] {
  return sql
    .exec<{ accountId: number; watchId: string }>(
      "SELECT account_id AS accountId, watch_id AS watchId FROM watches ORDER BY account_id, watch_id LIMIT ?",
      Watches.REPO_GLOBS + Watches.ONCE_REPO,
    )
    .toArray();
}

/** Globs the repository holds, over every watcher. */
function countGlobs(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM watch_globs").one()
    .n;
}

/** Index the globs of `w`, a watch on paths (none, for one on a thing). */
function putGlobs(
  sql: SqlStorage,
  w: Pick<Watches.Val, "accountId" | "watchId" | "ref" | "paths">,
): void {
  const indexRef = w.ref ?? "";
  for (const glob of w.paths)
    sql
      .exec(
        "INSERT INTO watch_globs (ref, prefix, account_id, watch_id, glob) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT DO NOTHING RETURNING glob",
        indexRef,
        prefixOfGlob(glob),
        w.accountId,
        w.watchId,
        glob,
      )
      .toArray();
}

/**
 * The glob index, built again from the watches a restore brought, so they fire: an export leaves
 * watch_globs out as derived. Into an empty table.
 */
function rebuildGlobs(sql: SqlStorage): void {
  for (const r of sql
    .exec<{
      accountId: number;
      watchId: string;
      ref: string;
      paths: string;
    }>(
      "SELECT account_id AS accountId, watch_id AS watchId, ref, paths FROM watches",
    )
    .toArray())
    putGlobs(sql, { ...r, paths: strings(r.paths) });
}

/** Write `w` as `ref`'s watch with its glob index, replacing what was there. */
function putWatch(sql: SqlStorage, w: Watches.Val): Watches.Val {
  deleteGlobs(sql, w);
  const indexRef = w.ref ?? "";
  putGlobs(sql, w);
  return watchOf(
    sql
      .exec<WatchRow>(
        "INSERT INTO watches (account_id, watch_id, ref, paths, created_at, updated_at, thing, why, expires_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (account_id, watch_id) DO UPDATE SET " +
          "ref = excluded.ref, paths = excluded.paths, updated_at = excluded.updated_at, " +
          "thing = excluded.thing, why = excluded.why, expires_at = excluded.expires_at RETURNING " +
          COLUMNS,
        w.accountId,
        w.watchId,
        indexRef,
        JSON.stringify(w.paths),
        w.createdAt,
        w.updatedAt,
        w.once?.thing ?? null,
        w.once?.why ?? null,
        w.once?.expiresAt ?? null,
      )
      .one(),
  );
}

function deleteGlobs(sql: SqlStorage, ref: Watches.Ref): void {
  sql
    .exec(
      "DELETE FROM watch_globs WHERE account_id = ? AND watch_id = ? RETURNING glob",
      ref.accountId,
      ref.watchId,
    )
    .toArray();
}

/** Remove a watch and its globs; what it was, if it was there. */
function deleteWatch(
  sql: SqlStorage,
  ref: Watches.Ref,
): Watches.Val | undefined {
  deleteGlobs(sql, ref);
  const r = sql
    .exec<WatchRow>(
      "DELETE FROM watches WHERE account_id = ? AND watch_id = ? RETURNING " +
        COLUMNS,
      ref.accountId,
      ref.watchId,
    )
    .toArray()[0];
  return r === undefined ? undefined : watchOf(r);
}

// --- watches that answer once ---

type OnceVal = Watches.Val & { readonly once: Watches.Once };
const isOnce = (w: Watches.Val): w is OnceVal => w.once !== undefined;

/** Whether anyone waits on `thing`. One point read. */
function anyWaiting(sql: SqlStorage, thing: Watches.Thing): boolean {
  return (
    sql.exec("SELECT 1 FROM watches WHERE thing = ? LIMIT 1", thing).toArray()
      .length > 0
  );
}

/** Who waits on `thing`, at most `limit`. */
function selectWaiting(
  sql: SqlStorage,
  thing: Watches.Thing,
  limit: number,
): OnceVal[] {
  return sql
    .exec<WatchRow>(
      "SELECT " +
        COLUMNS +
        " FROM watches WHERE thing = ? ORDER BY account_id, watch_id LIMIT ?",
      thing,
      limit,
    )
    .toArray()
    .map(watchOf)
    .filter(isOnce);
}

/** The watches whose time is up at `now`, the longest over first, at most `limit`. */
function selectExpired(sql: SqlStorage, now: number, limit: number): OnceVal[] {
  return sql
    .exec<WatchRow>(
      "SELECT " +
        COLUMNS +
        " FROM watches WHERE expires_at <= ? ORDER BY expires_at LIMIT ?",
      now,
      limit,
    )
    .toArray()
    .map(watchOf)
    .filter(isOnce);
}

function selectNextExpiry(sql: SqlStorage): number | null {
  return sql
    .exec<{ due: number | null }>(
      "SELECT MIN(expires_at) AS due FROM watches WHERE expires_at IS NOT NULL",
    )
    .one().due;
}

/** How many things `accountId` waits on here, or (null) everyone does. */
function countOnce(sql: SqlStorage, accountId: Repo.AccountId | null): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM watches WHERE thing IS NOT NULL AND (?1 IS NULL OR account_id = ?1)",
      accountId,
    )
    .one().n;
}

/** Whether any glob watches index key `watchRef` ('' the default branch, or a full ref). One point read. */
function anyOn(sql: SqlStorage, watchRef: string): boolean {
  return (
    sql
      .exec("SELECT 1 FROM watch_globs WHERE ref = ? LIMIT 1", watchRef)
      .toArray().length > 0
  );
}

/** A glob row: whose, and the glob. */
type GlobRow = {
  readonly accountId: number;
  readonly watchId: string;
  readonly glob: string;
};

/**
 * The globs on `watchRef` under any of `keys` (watches-glob keysOf of the changed paths), of
 * watches after `cursor` ("account\twatch", "" from the start), ≤ REPO_GLOBS rows.
 */
function selectGlobsUnder(
  sql: SqlStorage,
  watchRef: string,
  keys: readonly string[],
): GlobRow[] {
  return sql
    .exec<GlobRow>(
      "SELECT account_id AS accountId, watch_id AS watchId, glob FROM watch_globs " +
        "WHERE ref = ? AND prefix IN (SELECT value FROM json_each(?)) LIMIT ?",
      watchRef,
      JSON.stringify(keys),
      Watches.REPO_GLOBS,
    )
    .toArray();
}

/** The watches on `watchRef` after (account, watch), in that order, ≤ `limit`: a wide ring's page. */
function selectWatchesOn(
  sql: SqlStorage,
  watchRef: string,
  after: Watches.Ref | null,
  except: number | null,
  limit: number,
): Watches.Ref[] {
  return sql
    .exec<{ accountId: number; watchId: string }>(
      "SELECT DISTINCT account_id AS accountId, watch_id AS watchId FROM watch_globs " +
        "INDEXED BY watch_globs_ref_watch WHERE ref = ? AND (account_id, watch_id) > (?, ?) " +
        "AND account_id IS NOT ? ORDER BY account_id, watch_id LIMIT ?",
      watchRef,
      after?.accountId ?? -1,
      after?.watchId ?? "",
      except,
      limit,
    )
    .toArray();
}

// --- pending updates ---

/** A ref update waiting to ring. */
type PendingRow = {
  readonly seq: number;
  readonly ref: string;
  readonly watchRef: string;
  readonly before: string;
  readonly after: string;
  readonly paths: string | null;
  readonly oids: string | null;
  readonly truncated: number;
  readonly actor: number | null;
  readonly actorOwner: number | null;
  readonly at: number;
  readonly cursor: string;
  readonly attempts: number;
};

interface PendingInsert {
  readonly ref: string;
  readonly watchRef: string;
  readonly before: string;
  readonly after: string;
  readonly paths: readonly string[] | null;
  readonly oids: readonly (readonly [string, string])[] | null;
  readonly truncated: boolean;
  readonly actor: Repo.Actor | null;
  readonly at: number;
}

function insertPending(sql: SqlStorage, p: PendingInsert): number {
  return sql
    .exec<{ seq: number }>(
      "INSERT INTO watch_pending (ref, watch_ref, before, after, paths, oids, truncated, actor, actor_owner, at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
      p.ref,
      p.watchRef,
      p.before,
      p.after,
      p.paths === null ? null : JSON.stringify(p.paths),
      p.oids === null ? null : JSON.stringify(p.oids),
      p.truncated ? 1 : 0,
      p.actor?.accountId ?? null,
      p.actor?.ownerId ?? null,
      p.at,
    )
    .one().seq;
}

const PENDING_COLUMNS =
  "seq, ref, watch_ref AS watchRef, before, after, paths, oids, truncated, actor, actor_owner AS actorOwner, at, cursor, attempts";

/** The oldest update waiting. */
function selectFirstPending(sql: SqlStorage): PendingRow | undefined {
  return sql
    .exec<PendingRow>(
      "SELECT " + PENDING_COLUMNS + " FROM watch_pending ORDER BY seq LIMIT 1",
    )
    .toArray()[0];
}

/** The engine said what the update changed: its paths, and whether there were more. */
function setPendingPaths(
  sql: SqlStorage,
  seq: number,
  paths: readonly string[],
  truncated: boolean,
): void {
  sql
    .exec(
      "UPDATE watch_pending SET paths = ?, truncated = ? WHERE seq = ? RETURNING seq",
      JSON.stringify(paths),
      truncated ? 1 : 0,
      seq,
    )
    .toArray();
}

/** One more failed engine read; how many so far. */
function countPendingAttempt(sql: SqlStorage, seq: number): number {
  return (
    sql
      .exec<{ attempts: number }>(
        "UPDATE watch_pending SET attempts = attempts + 1 WHERE seq = ? RETURNING attempts",
        seq,
      )
      .toArray()[0]?.attempts ?? 0
  );
}

function setPendingCursor(sql: SqlStorage, seq: number, cursor: string): void {
  sql
    .exec(
      "UPDATE watch_pending SET cursor = ? WHERE seq = ? RETURNING seq",
      cursor,
      seq,
    )
    .toArray();
}

function deletePending(sql: SqlStorage, seq: number): void {
  sql
    .exec("DELETE FROM watch_pending WHERE seq = ? RETURNING seq", seq)
    .toArray();
}

// --- marks ---

/** Set the ring mark; true when it was unset (the caller enqueues watches/ring). */
function armRing(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "UPDATE watches_marks SET ring = 1 WHERE one = 1 AND ring IS NULL RETURNING ring",
      )
      .toArray().length > 0
  );
}

function clearRing(sql: SqlStorage): void {
  sql
    .exec("UPDATE watches_marks SET ring = NULL WHERE one = 1 RETURNING one")
    .toArray();
}

/** Set the expiry mark; true when it was unset (the caller enqueues watches/expire). */
function armExpire(sql: SqlStorage, due: number): boolean {
  return (
    sql
      .exec(
        "UPDATE watches_marks SET expire_due = ? WHERE one = 1 AND expire_due IS NULL RETURNING expire_due",
        due,
      )
      .toArray().length > 0
  );
}

function setExpireDue(sql: SqlStorage, due: number | null): void {
  sql
    .exec(
      "UPDATE watches_marks SET expire_due = ? WHERE one = 1 RETURNING one",
      due,
    )
    .toArray();
}

function armSweep(sql: SqlStorage, due: number): boolean {
  return (
    sql
      .exec(
        "UPDATE watches_marks SET sweep_due = ? WHERE one = 1 AND sweep_due IS NULL RETURNING sweep_due",
        due,
      )
      .toArray().length > 0
  );
}

function setSweepDue(sql: SqlStorage, due: number | null): void {
  sql
    .exec(
      "UPDATE watches_marks SET sweep_due = ? WHERE one = 1 RETURNING one",
      due,
    )
    .toArray();
}

function selectNextSweepDue(sql: SqlStorage): number | null {
  return sql
    .exec<{
      due: number | null;
    }>("SELECT MIN(kept_until) AS due FROM watches_versions")
    .one().due;
}

export type { PendingRow, PendingInsert, GlobRow };
export {
  rebuildGlobs,
  watchesMigrations as migrations,
  VERSIONS_TABLE,
  selectWatch as select,
  selectWatchesOf as selectOf,
  selectAllWatchRefs as selectAllRefs,
  countGlobs,
  putWatch as put,
  deleteWatch as delete,
  anyWaiting,
  selectWaiting,
  selectExpired,
  selectNextExpiry,
  countOnce,
  armExpire,
  setExpireDue,
  anyOn,
  selectGlobsUnder,
  selectWatchesOn,
  insertPending,
  selectFirstPending,
  setPendingPaths,
  countPendingAttempt,
  setPendingCursor,
  deletePending,
  armRing,
  clearRing,
  armSweep,
  setSweepDue,
  selectNextSweepDue,
};
