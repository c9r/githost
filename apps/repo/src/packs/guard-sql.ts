// The roots log's update guard (migrations/packs/0022-update-guard.sql): the packs listed at the
// update with what the last scan before it judged, the first replacement's day, the week a
// replaced one is kept, the replacements held for a person, and clean-up stopped by a pack put
// back. Read and written by reclaim-ops.ts (the rewrite's swap), jobs-ops.ts (the repack's),
// collect-ops.ts, and the administrator's POST /packs/guard.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as PacksSql from "./packs-sql.ts";

/** A pack listed at the update (pack_guard). */
interface GuardedPack {
  readonly key: string;
  readonly objects: number;
  readonly bytes: number;
  /** Listed hidden: put back, it's hidden again. */
  readonly hidden: boolean;
  /** The last scan's before the update, or null where none had looked. */
  readonly unreachable: number | null;
  readonly duplicates: number | null;
  /**
   * Of its bytes, those that scan found only hidden roots reach (kept tips, drafts, open decisions):
   * they may go when those roots do. All of them for a pack listed hidden; null where none had looked.
   */
  readonly onlyHidden: number | null;
  readonly scannedAt: number | null;
  /** When it was first replaced, or null. */
  readonly replacedAt: number | null;
  /** Why a rewrite of it is held for a person, or null. */
  readonly held: string | null;
  readonly heldAt: number | null;
  /** When a person let a held rewrite of it go: it isn't compared again. */
  readonly releasedAt: number | null;
}

/** The first replacement since the update, recorded a day before anything is replaced. */
interface GuardFirst {
  readonly pack: string;
  /** The pack's bytes, and those the replacement would leave out of every pack. */
  readonly bytes: number;
  readonly dropped: number;
  /**
   * What the last scan before the update judged it held that nothing needs (unreachable and
   * duplicated), or that only hidden roots reached; null for unscanned.
   */
  readonly judged: number | null;
  /** Branches and tags deleted or force-pushed since that scan: what may have left more to drop. */
  readonly changed: number;
  /**
   * The rewrite that replaced it once the day was out, run again from the start: what it dropped,
   * and when. Absent until then.
   */
  readonly then?: { readonly dropped: number; readonly at: number };
}

/** The repository's guard (pack_guard_state), there only where packs were listed at the update. */
interface GuardState {
  readonly since: number;
  readonly first: GuardFirst | null;
  readonly firstAt: number | null;
  readonly removalAt: number | null;
  readonly stoppedAt: number | null;
  readonly stopped: string | null;
}

type GuardedRow = {
  key: string;
  objects: number;
  bytes: number;
  hidden: number;
  unreachable: number | null;
  duplicates: number | null;
  only_hidden: number | null;
  scanned_at: number | null;
  replaced_at: number | null;
  held: string | null;
  held_at: number | null;
  released_at: number | null;
};

const guardedOf = (r: GuardedRow): GuardedPack => ({
  key: r.key,
  objects: r.objects,
  bytes: r.bytes,
  hidden: r.hidden !== 0,
  unreachable: r.unreachable,
  duplicates: r.duplicates,
  onlyHidden: r.only_hidden,
  scannedAt: r.scanned_at,
  replacedAt: r.replaced_at,
  held: r.held,
  heldAt: r.held_at,
  releasedAt: r.released_at,
});

function selectGuarded(sql: SqlStorage, key: string): GuardedPack | undefined {
  const [row] = sql
    .exec<GuardedRow>("SELECT * FROM pack_guard WHERE key = ?", key)
    .toArray();
  return row === undefined ? undefined : guardedOf(row);
}

function selectState(sql: SqlStorage): GuardState | undefined {
  const [row] = sql
    .exec<{
      since: number;
      first: string | null;
      first_at: number | null;
      removal_at: number | null;
      stopped_at: number | null;
      stopped: string | null;
    }>(
      "SELECT since, first, first_at, removal_at, stopped_at, stopped FROM pack_guard_state WHERE id = 1",
    )
    .toArray();
  if (row === undefined) return undefined;
  return {
    since: row.since,
    first: row.first === null ? null : (JSON.parse(row.first) as GuardFirst),
    firstAt: row.first_at,
    removalAt: row.removal_at,
    stoppedAt: row.stopped_at,
    stopped: row.stopped,
  };
}

/** Record the first replacement since the update, once. */
function setFirst(sql: SqlStorage, first: GuardFirst, at: number): void {
  sql.exec(
    "UPDATE pack_guard_state SET first = ?, first_at = ? WHERE id = 1 AND first_at IS NULL",
    JSON.stringify(first),
    at,
  );
}

/** The first replacement's pack replaced at last: what the rewrite that did it dropped. */
function setFirstThen(sql: SqlStorage, dropped: number, at: number): void {
  const first = selectState(sql)?.first;
  if (first === undefined || first === null) return;
  sql.exec(
    "UPDATE pack_guard_state SET first = ? WHERE id = 1",
    JSON.stringify({ ...first, then: { dropped, at } }),
  );
}

/** A guarded pack replaced: kept a week from its first replacement. */
function setReplaced(sql: SqlStorage, key: string, at: number): void {
  sql.exec(
    "UPDATE pack_guard SET replaced_at = COALESCE(replaced_at, ?) WHERE key = ?",
    at,
    key,
  );
}

/** A rewrite of `key` held for a person: none is started until they let it go. */
function hold(sql: SqlStorage, key: string, why: string, at: number): void {
  sql.exec(
    "UPDATE pack_guard SET held = ?, held_at = ? WHERE key = ?",
    why,
    at,
    key,
  );
}

/** Let a held rewrite go (or every one, with no key): it swaps uncompared. → how many were held. */
function release(sql: SqlStorage, at: number, key?: string): number {
  return key === undefined
    ? sql.exec(
        "UPDATE pack_guard SET held = NULL, held_at = NULL, released_at = ? WHERE held IS NOT NULL",
        at,
      ).rowsWritten
    : sql.exec(
        "UPDATE pack_guard SET held = NULL, held_at = NULL, released_at = ? WHERE key = ? AND held IS NOT NULL",
        at,
        key,
      ).rowsWritten;
}

/** The packs held for a person, oldest first. */
function selectHeld(
  sql: SqlStorage,
): { key: string; why: string; at: number }[] {
  return sql
    .exec<{ key: string; held: string; held_at: number }>(
      "SELECT key, held, held_at FROM pack_guard WHERE held IS NOT NULL ORDER BY held_at",
    )
    .toArray()
    .map((r) => ({ key: r.key, why: r.held, at: r.held_at }));
}

/** The keys held for a person. */
function selectHeldKeys(sql: SqlStorage): Set<string> {
  return new Set(
    sql
      .exec<{ key: string }>(
        "SELECT key FROM pack_guard WHERE held IS NOT NULL",
      )
      .toArray()
      .map((r) => r.key),
  );
}

/** Guarded packs replaced and still kept (their garbage rows not yet collected): how many, and their bytes. */
function selectKept(sql: SqlStorage): { packs: number; bytes: number } {
  const [row] = sql
    .exec<{ packs: number; bytes: number | null }>(
      "SELECT COUNT(*) AS packs, SUM(g.bytes) AS bytes FROM pack_guard g WHERE g.replaced_at IS NOT NULL AND EXISTS (SELECT 1 FROM pack_garbage x WHERE x.key = g.key)",
    )
    .toArray();
  return { packs: row?.packs ?? 0, bytes: row?.bytes ?? 0 };
}

/** Keep the garbage row of a replaced guarded pack until `until`, from which collect counts its grace. */
function keep(sql: SqlStorage, key: string, until: number): void {
  sql.exec("UPDATE pack_garbage SET at = MAX(at, ?) WHERE key = ?", until, key);
}

/**
 * A removal someone asked for: recorded, so no kept pack is put back that may hold what it removed,
 * and every kept pack goes as it would have without the guard, its grace from its replacement.
 * `grace` is collect's (COLLECT_GRACE_MS): its row's `at` is what collect counts the grace from.
 * → how many kept packs it sends on.
 */
function noteRemoval(sql: SqlStorage, at: number): number {
  sql.exec("UPDATE pack_guard_state SET removal_at = ? WHERE id = 1", at);
  return sql.exec(
    "UPDATE pack_garbage SET at = (SELECT g.replaced_at FROM pack_guard g WHERE g.key = pack_garbage.key) WHERE key IN (SELECT key FROM pack_guard WHERE replaced_at IS NOT NULL) AND at > (SELECT g.replaced_at FROM pack_guard g WHERE g.key = pack_garbage.key)",
  ).rowsWritten;
}

/** A kept pack put back: listed again, it's guarded as before it was replaced. */
function putBack(sql: SqlStorage, key: string): void {
  sql.exec("UPDATE pack_guard SET replaced_at = NULL WHERE key = ?", key);
}

/** Clean-up stopped in this repository until a person restarts it (an old pack put back). */
function stop(sql: SqlStorage, why: string, at: number): void {
  sql.exec(
    "UPDATE pack_guard_state SET stopped = ?, stopped_at = ? WHERE id = 1",
    why,
    at,
  );
}

/** Clean-up started again. → whether it was stopped. */
function restart(sql: SqlStorage): boolean {
  return (
    sql.exec(
      "UPDATE pack_guard_state SET stopped = NULL, stopped_at = NULL WHERE id = 1 AND stopped_at IS NOT NULL",
    ).rowsWritten > 0
  );
}

/**
 * Whether clean-up waits here for a person: stopped, and no removal asked for. A removal goes through
 * all the same (a secret mustn't wait on a pause someone may forget to lift), and the stop holds again
 * once it's settled; a pack put back is refused anything removed after it was replaced.
 */
function stopped(sql: SqlStorage): boolean {
  return (
    selectState(sql)?.stoppedAt != null &&
    PacksSql.selectWork(sql, PacksSql.RECLAIM_ASKED) === undefined
  );
}

/**
 * A repack merged guarded packs: its output holds what they did, judged only by the code before
 * the update, so it's guarded in their place. What they held unreachable, or only hidden roots
 * reached, it holds still (a merge drops duplicates only), and what they duplicated it doesn't.
 */
function passOn(
  sql: SqlStorage,
  inputs: readonly string[],
  output: {
    readonly key: string;
    readonly objects: number;
    readonly bytes: number;
  },
  hidden: boolean,
): void {
  const [row] = sql
    .exec<{
      guarded: number;
      unreachable: number | null;
      unscanned: number;
      only_hidden: number | null;
      unknown: number;
    }>(
      `SELECT COUNT(*) AS guarded, SUM(unreachable) AS unreachable, SUM(unreachable IS NULL) AS unscanned, SUM(only_hidden) AS only_hidden, SUM(only_hidden IS NULL) AS unknown FROM pack_guard WHERE key IN (SELECT value FROM json_each(?))`,
      JSON.stringify(inputs),
    )
    .toArray();
  if (row === undefined || row.guarded === 0) return;
  sql.exec(
    "INSERT OR IGNORE INTO pack_guard (key, objects, bytes, hidden, unreachable, duplicates, only_hidden, scanned_at) VALUES (?, ?, ?, ?, ?, 0, ?, NULL)",
    output.key,
    output.objects,
    output.bytes,
    hidden ? 1 : 0,
    row.unscanned > 0 ? null : (row.unreachable ?? 0),
    row.unknown > 0 ? null : (row.only_hidden ?? 0),
  );
}

/** Branches and tags deleted or force-pushed after `since` (ref_log's replaced updates). */
function countReplaced(sql: SqlStorage, since: number): number {
  const [row] = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM ref_log WHERE replaced = 1 AND at > ?",
      since,
    )
    .toArray();
  return row?.n ?? 0;
}

export type {
  GuardedPack as Guarded,
  GuardFirst as First,
  GuardState as State,
};
export {
  countReplaced,
  hold,
  keep,
  noteRemoval,
  passOn,
  putBack,
  release,
  restart,
  selectGuarded,
  selectHeld,
  selectHeldKeys,
  selectKept,
  selectState,
  setFirst,
  setFirstThen,
  setReplaced,
  stop,
  stopped,
};
