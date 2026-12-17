// The overlap aspect's tables (migrations/overlap): the path index of active work, pushes waiting
// to fold, what a pull request's pass measured, the overlaps already told, and the marks. Every
// statement is bounded by REF_PATHS rows of one ref, a page's LIMIT, or a step's.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/overlap/0001-overlap.sql";
import migration0002 from "../../migrations/overlap/0002-watched.sql";
import migration0003 from "../../migrations/overlap/0003-remeasure.sql";
import type * as Repo from "../repo/repo.ts";

const overlapMigrations: readonly Migration[] = [
  { aspect: "overlap", version: 1, name: "overlap", sql: migration0001 },
  { aspect: "overlap", version: 2, name: "watched", sql: migration0002 },
  { aspect: "overlap", version: 3, name: "remeasure", sql: migration0003 },
];

/** A JSON column holding a list of strings (written by this module); [] if it isn't one. */
function strings(json: string | null): string[] {
  if (json === null) return [];
  const v: unknown = JSON.parse(json);
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

/** A row of the index, as the reads take it (its pull request is joined by the ops). */
type PathRow = {
  readonly path: string;
  readonly ref: string;
  readonly agentId: number | null;
  readonly ownerId: number | null;
  readonly pushedAt: number;
};

const PATH_COLUMNS =
  "path, ref, agent_id AS agentId, owner_id AS ownerId, last_push_at AS pushedAt";

// --- the index ---

/**
 * A page of forgetting `ref` (a branch deleted, a pull request closed): its rows (≤ REF_PATHS by
 * construction), its measure, and ≤ `page` of the overlaps told of it on each side. True when
 * nothing of it is left. Its later pushes, still waiting, stay: they fold after.
 */
function forgetPage(sql: SqlStorage, ref: string, page: number): boolean {
  sql
    .exec("DELETE FROM branch_paths WHERE ref = ? RETURNING ref", ref)
    .toArray();
  sql
    .exec("DELETE FROM overlap_measured WHERE ref = ? RETURNING ref", ref)
    .toArray();
  let gone = 0;
  for (const side of ["a", "b"])
    gone += sql
      .exec(
        "DELETE FROM overlap_seen WHERE (a, b) IN (SELECT a, b FROM overlap_seen WHERE " +
          side +
          " = ? LIMIT ?) RETURNING a",
        ref,
        page,
      )
      .toArray().length;
  return (
    gone < page &&
    sql
      .exec("SELECT 1 FROM overlap_seen WHERE a = ? OR b = ? LIMIT 1", ref, ref)
      .toArray().length === 0
  );
}

/** `ref`'s rows (≤ REF_PATHS by construction): a stale branch's, its told overlaps forgotten after. */
function deleteRefRows(sql: SqlStorage, ref: string): void {
  sql
    .exec("DELETE FROM branch_paths WHERE ref = ? RETURNING ref", ref)
    .toArray();
}

/** Every row of `ref` is as fresh as its last push. */
function touchRef(sql: SqlStorage, ref: string, at: number): void {
  sql
    .exec(
      "UPDATE branch_paths SET last_push_at = ? WHERE ref = ? RETURNING path",
      at,
      ref,
    )
    .toArray();
}

function deletePaths(
  sql: SqlStorage,
  ref: string,
  paths: readonly string[],
): void {
  sql
    .exec(
      "DELETE FROM branch_paths WHERE ref = ? AND path IN (SELECT value FROM json_each(?)) RETURNING path",
      ref,
      JSON.stringify(paths),
    )
    .toArray();
}

function countRef(sql: SqlStorage, ref: string): number {
  return sql
    .exec<{
      n: number;
    }>("SELECT COUNT(*) AS n FROM branch_paths WHERE ref = ?", ref)
    .one().n;
}

/** Which of `paths` `ref` already has. */
function selectKnown(
  sql: SqlStorage,
  ref: string,
  paths: readonly string[],
): Set<string> {
  return new Set(
    sql
      .exec<{ path: string }>(
        "SELECT path FROM branch_paths WHERE ref = ? AND path IN (SELECT value FROM json_each(?))",
        ref,
        JSON.stringify(paths),
      )
      .toArray()
      .map((r) => r.path),
  );
}

/** Who pushed: an account and its person. */
interface Pusher {
  readonly agentId: Repo.AccountId | null;
  readonly ownerId: Repo.AccountId | null;
}

/** `paths` of `ref` as pushed by `p` at `at`: known ones take the pusher, new ones are added. */
function upsertPaths(
  sql: SqlStorage,
  ref: string,
  paths: readonly string[],
  p: Pusher,
  at: number,
): void {
  sql
    .exec(
      "INSERT INTO branch_paths (ref, path, agent_id, owner_id, last_push_at) " +
        "SELECT ?, value, ?, ?, ? FROM json_each(?) WHERE true " +
        "ON CONFLICT (ref, path) DO UPDATE SET agent_id = excluded.agent_id, " +
        "owner_id = excluded.owner_id, last_push_at = excluded.last_push_at RETURNING path",
      ref,
      p.agentId,
      p.ownerId,
      at,
      JSON.stringify(paths),
    )
    .toArray();
}

/** `ref`'s rows of `paths` it already has take pusher `p`: the ones a push changed. Adds none. */
function setPushers(
  sql: SqlStorage,
  ref: string,
  paths: readonly string[],
  p: Pusher,
  at: number,
): void {
  sql
    .exec(
      "UPDATE branch_paths SET agent_id = ?, owner_id = ?, last_push_at = ? " +
        "WHERE ref = ? AND path IN (SELECT value FROM json_each(?)) RETURNING path",
      p.agentId,
      p.ownerId,
      at,
      ref,
      JSON.stringify(paths),
    )
    .toArray();
}

/** Who last pushed to `ref`, as one of its rows says; undefined when it has none. */
function selectRefPusher(
  sql: SqlStorage,
  ref: string,
): (Pusher & { readonly pushedAt: number }) | undefined {
  return sql
    .exec<{ agentId: number | null; ownerId: number | null; pushedAt: number }>(
      "SELECT agent_id AS agentId, owner_id AS ownerId, last_push_at AS pushedAt FROM branch_paths " +
        "WHERE ref = ? ORDER BY last_push_at DESC LIMIT 1",
      ref,
    )
    .toArray()[0];
}

/** `ref`'s rows become exactly `paths` (≤ REF_PATHS): those not listed go, missing ones are added as `p`'s. */
function replaceRef(
  sql: SqlStorage,
  ref: string,
  paths: readonly string[],
  p: Pusher,
  at: number,
): void {
  const list = JSON.stringify(paths);
  sql
    .exec(
      "DELETE FROM branch_paths WHERE ref = ? AND path NOT IN (SELECT value FROM json_each(?)) RETURNING path",
      ref,
      list,
    )
    .toArray();
  sql
    .exec(
      "INSERT INTO branch_paths (ref, path, agent_id, owner_id, last_push_at) " +
        "SELECT ?, value, ?, ?, ? FROM json_each(?) WHERE true ON CONFLICT (ref, path) DO NOTHING RETURNING path",
      ref,
      p.agentId,
      p.ownerId,
      at,
      list,
    )
    .toArray();
}

function selectMeasured(sql: SqlStorage, ref: string): string | undefined {
  return sql
    .exec<{
      oid: string;
    }>("SELECT oid FROM overlap_measured WHERE ref = ?", ref)
    .toArray()[0]?.oid;
}

function setMeasured(sql: SqlStorage, ref: string, oid: string): void {
  sql
    .exec(
      "INSERT INTO overlap_measured (ref, oid) VALUES (?, ?) ON CONFLICT (ref) DO UPDATE SET oid = excluded.oid RETURNING ref",
      ref,
      oid,
    )
    .toArray();
}

function forgetMeasured(sql: SqlStorage, ref: string): void {
  sql
    .exec("DELETE FROM overlap_measured WHERE ref = ? RETURNING ref", ref)
    .toArray();
}

// --- reads ---

/** Other refs' rows on any of `paths`, ≤ `limit` (no order: the LIMIT stops the read early). */
function selectOthersOn(
  sql: SqlStorage,
  ref: string,
  paths: readonly string[],
  limit: number,
): PathRow[] {
  return sql
    .exec<PathRow>(
      "SELECT " +
        PATH_COLUMNS +
        " FROM branch_paths INDEXED BY branch_paths_path WHERE path IN (SELECT value FROM json_each(?)) AND ref != ? LIMIT ?",
      JSON.stringify(paths),
      ref,
      limit,
    )
    .toArray();
}

/** Other refs' rows on `ref`'s paths (optionally one path), ≤ `limit`: a join that stops at the limit. */
function selectOthersOfRef(
  sql: SqlStorage,
  ref: string,
  path: string | null,
  limit: number,
): PathRow[] {
  return sql
    .exec<PathRow>(
      "SELECT b.path, b.ref, b.agent_id AS agentId, b.owner_id AS ownerId, b.last_push_at AS pushedAt " +
        "FROM branch_paths a JOIN branch_paths b INDEXED BY branch_paths_path ON b.path = a.path AND b.ref != a.ref " +
        "WHERE a.ref = ? AND (? IS NULL OR a.path = ?) LIMIT ?",
      ref,
      path,
      path,
      limit,
    )
    .toArray();
}

/** Every ref's row on `path`, ≤ `limit`. */
function selectOnPath(sql: SqlStorage, path: string, limit: number): PathRow[] {
  return sql
    .exec<PathRow>(
      "SELECT " +
        PATH_COLUMNS +
        " FROM branch_paths INDEXED BY branch_paths_path WHERE path = ? ORDER BY last_push_at DESC LIMIT ?",
      path,
      limit,
    )
    .toArray();
}

/** The paths `ref` and `other` share, in path order, ≤ `limit`, with `other`'s pusher of each. */
function selectShared(
  sql: SqlStorage,
  ref: string,
  other: string,
  limit: number,
): PathRow[] {
  return sql
    .exec<PathRow>(
      "SELECT b.path, b.ref, b.agent_id AS agentId, b.owner_id AS ownerId, b.last_push_at AS pushedAt " +
        "FROM branch_paths a JOIN branch_paths b ON b.ref = ? AND b.path = a.path WHERE a.ref = ? ORDER BY a.path LIMIT ?",
      other,
      ref,
      limit,
    )
    .toArray();
}

/** The paths `a` and `b` (a < b) shared when last told. */
function selectSeen(sql: SqlStorage, a: string, b: string): Set<string> {
  return new Set(
    strings(
      sql
        .exec<{
          paths: string;
        }>("SELECT paths FROM overlap_seen WHERE a = ? AND b = ?", a, b)
        .toArray()[0]?.paths ?? null,
    ),
  );
}

function putSeen(
  sql: SqlStorage,
  a: string,
  b: string,
  paths: readonly string[],
  at: number,
): void {
  sql
    .exec(
      "INSERT INTO overlap_seen (a, b, paths, at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (a, b) DO UPDATE SET paths = excluded.paths, at = excluded.at RETURNING a",
      a,
      b,
      JSON.stringify(paths),
      at,
    )
    .toArray();
}

// --- pending pushes ---

/** What a pending row asks of the fold (the migration's overlap_pending). */
type PendingKind = "push" | "measure" | "replace" | "forget" | "watched";

type PendingRow = {
  readonly seq: number;
  readonly kind: PendingKind;
  readonly attempts: number;
  readonly ref: string;
  readonly oid: string;
  readonly paths: string | null;
  readonly reverted: string;
  readonly actor: number | null;
  readonly actorOwner: number | null;
  readonly at: number;
  /** A watched row's last agent told (0: none yet). */
  readonly cursor: number;
};

interface PendingInsert {
  readonly kind: PendingKind;
  readonly ref: string;
  readonly oid: string;
  readonly paths: readonly string[] | null;
  readonly reverted: readonly string[];
  readonly actor: Repo.Actor | null;
  readonly at: number;
}

function insertPending(sql: SqlStorage, p: PendingInsert): void {
  sql
    .exec(
      "INSERT INTO overlap_pending (kind, ref, oid, paths, reverted, actor, actor_owner, at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
      p.kind,
      p.ref,
      p.oid,
      p.paths === null ? null : JSON.stringify(p.paths),
      JSON.stringify(p.reverted),
      p.actor?.accountId ?? null,
      p.actor?.ownerId ?? null,
      p.at,
    )
    .toArray();
}

/** The oldest pushes waiting, ≤ `limit`. */
function selectPending(sql: SqlStorage, limit: number): PendingRow[] {
  return sql
    .exec<PendingRow>(
      "SELECT seq, kind, attempts, ref, oid, paths, reverted, actor, actor_owner AS actorOwner, at, cursor " +
        "FROM overlap_pending ORDER BY seq LIMIT ?",
      limit,
    )
    .toArray();
}

/** A watched row told the agents through `cursor`. */
function setPendingCursor(sql: SqlStorage, seq: number, cursor: number): void {
  sql
    .exec(
      "UPDATE overlap_pending SET cursor = ? WHERE seq = ? RETURNING seq",
      cursor,
      seq,
    )
    .toArray();
}

/** The next ≤ `limit` agents with open work after `after`, by id: one indexed seek each. */
function selectAgentsAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): number[] {
  const out: number[] = [];
  let from = after;
  while (out.length < limit) {
    const next = sql
      .exec<{ agentId: number }>(
        "SELECT agent_id AS agentId FROM branch_paths INDEXED BY branch_paths_agents WHERE owner_id IS NOT NULL AND agent_id > ? ORDER BY agent_id LIMIT 1",
        from,
      )
      .toArray()[0];
    if (next === undefined) break;
    out.push(next.agentId);
    from = next.agentId;
  }
  return out;
}

/** A measure answered: the branch's paths, to replace its rows with. */
function setPendingReplace(
  sql: SqlStorage,
  seq: number,
  paths: readonly string[],
): void {
  sql
    .exec(
      "UPDATE overlap_pending SET kind = 'replace', paths = ? WHERE seq = ? RETURNING seq",
      JSON.stringify(paths),
      seq,
    )
    .toArray();
}

/** A measure the engine refused, or kept failing: it folds as the push it was. */
function setPendingPush(sql: SqlStorage, seq: number): void {
  sql
    .exec(
      "UPDATE overlap_pending SET kind = 'push' WHERE seq = ? RETURNING seq",
      seq,
    )
    .toArray();
}

/** One more failed engine read for a measure; how many so far. */
function countPendingAttempt(sql: SqlStorage, seq: number): number {
  return (
    sql
      .exec<{ attempts: number }>(
        "UPDATE overlap_pending SET attempts = attempts + 1 WHERE seq = ? RETURNING attempts",
        seq,
      )
      .toArray()[0]?.attempts ?? 0
  );
}

function deletePending(sql: SqlStorage, seq: number): void {
  sql
    .exec("DELETE FROM overlap_pending WHERE seq = ? RETURNING seq", seq)
    .toArray();
}

function anyPending(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM overlap_pending LIMIT 1").toArray().length > 0;
}

// --- staleness ---

/** Refs with a row last pushed before `cutoff`, from ≤ `limit` rows. */
function selectStaleRefs(
  sql: SqlStorage,
  cutoff: number,
  limit: number,
): string[] {
  return sql
    .exec<{ ref: string }>(
      "SELECT DISTINCT ref FROM (SELECT ref FROM branch_paths INDEXED BY branch_paths_pushed " +
        "WHERE last_push_at < ? LIMIT ?)",
      cutoff,
      limit,
    )
    .toArray()
    .map((r) => r.ref);
}

function selectOldestPush(sql: SqlStorage): number | null {
  return sql
    .exec<{
      t: number | null;
    }>("SELECT MIN(last_push_at) AS t FROM branch_paths")
    .one().t;
}

// --- marks ---

/** Set the fold mark; true when it was unset (the caller enqueues overlap/fold). */
function armFold(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "UPDATE overlap_marks SET fold = 1 WHERE one = 1 AND fold IS NULL RETURNING fold",
      )
      .toArray().length > 0
  );
}

function clearFold(sql: SqlStorage): void {
  sql
    .exec("UPDATE overlap_marks SET fold = NULL WHERE one = 1 RETURNING one")
    .toArray();
}

function armSweep(sql: SqlStorage, due: number): boolean {
  return (
    sql
      .exec(
        "UPDATE overlap_marks SET sweep_due = ? WHERE one = 1 AND sweep_due IS NULL RETURNING sweep_due",
        due,
      )
      .toArray().length > 0
  );
}

function setSweepDue(sql: SqlStorage, due: number | null): void {
  sql
    .exec(
      "UPDATE overlap_marks SET sweep_due = ? WHERE one = 1 RETURNING one",
      due,
    )
    .toArray();
}

/** The indexed refs after `after` in name order, ≤ `limit`: one seek of the primary key each. */
function selectRefsAfter(
  sql: SqlStorage,
  after: string,
  limit: number,
): string[] {
  const refs: string[] = [];
  let at = after;
  while (refs.length < limit) {
    const row = sql
      .exec<{
        ref: string;
      }>("SELECT ref FROM branch_paths WHERE ref > ? ORDER BY ref LIMIT 1", at)
      .toArray()[0];
    if (row === undefined) break;
    refs.push(row.ref);
    at = row.ref;
  }
  return refs;
}

/** `ref`'s rows other than `paths` (≤ REF_PATHS by construction): what its base now has. */
function keepPaths(
  sql: SqlStorage,
  ref: string,
  paths: readonly string[],
): number {
  return sql
    .exec(
      "DELETE FROM branch_paths WHERE ref = ? AND path NOT IN (SELECT value FROM json_each(?)) RETURNING path",
      ref,
      JSON.stringify(paths),
    )
    .toArray().length;
}

/** Whether a push of `ref` waits to fold (its own measure will answer for it). */
function anyPendingOf(sql: SqlStorage, ref: string): boolean {
  return (
    sql
      .exec("SELECT 1 FROM overlap_pending WHERE ref = ? LIMIT 1", ref)
      .toArray().length > 0
  );
}

type Remeasure = {
  readonly armed: boolean;
  readonly base: string | null;
  readonly after: string;
};

function selectRemeasure(sql: SqlStorage): Remeasure {
  const row = sql
    .exec<{
      remeasure: number | null;
      base: string | null;
      after: string;
    }>(
      "SELECT remeasure, remeasure_base AS base, remeasure_after AS after FROM overlap_marks WHERE one = 1",
    )
    .one();
  return { armed: row.remeasure !== null, base: row.base, after: row.after };
}

/** Arm a pass from the start; true when it wasn't armed (the caller enqueues overlap/remeasure). */
function armRemeasure(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "UPDATE overlap_marks SET remeasure = 1, remeasure_base = NULL, remeasure_after = '' " +
          "WHERE one = 1 AND remeasure IS NULL RETURNING one",
      )
      .toArray().length > 0
  );
}

/** The pass's place: its base and the last ref measured. */
function setRemeasure(
  sql: SqlStorage,
  base: string | null,
  after: string,
): void {
  sql
    .exec(
      "UPDATE overlap_marks SET remeasure_base = ?, remeasure_after = ? WHERE one = 1 RETURNING one",
      base,
      after,
    )
    .toArray();
}

function clearRemeasure(sql: SqlStorage): void {
  sql
    .exec(
      "UPDATE overlap_marks SET remeasure = NULL, remeasure_base = NULL, remeasure_after = '' WHERE one = 1 RETURNING one",
    )
    .toArray();
}

export type {
  PathRow,
  PendingInsert,
  PendingKind,
  PendingRow,
  Pusher,
  Remeasure,
};
export {
  selectRefsAfter,
  keepPaths,
  anyPendingOf,
  selectRemeasure,
  armRemeasure,
  setRemeasure,
  clearRemeasure,
  overlapMigrations as migrations,
  setPushers,
  setPendingCursor,
  selectAgentsAfter,
  strings,
  forgetPage,
  deleteRefRows,
  touchRef,
  deletePaths,
  countRef,
  selectKnown,
  upsertPaths,
  selectRefPusher,
  replaceRef,
  selectMeasured,
  setMeasured,
  forgetMeasured,
  selectOthersOn,
  selectOthersOfRef,
  selectOnPath,
  selectShared,
  selectSeen,
  putSeen,
  insertPending,
  selectPending,
  deletePending,
  setPendingReplace,
  setPendingPush,
  countPendingAttempt,
  anyPending,
  selectStaleRefs,
  selectOldestPush,
  armFold,
  clearFold,
  armSweep,
  setSweepDue,
};
