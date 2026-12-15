// Retention: how a Durable Object deletes what it keeps only for a while (PRODUCT.md "How long
// githost keeps things"; docs/selfhost/retention.md).
//
// Each window is a *pass*: one bounded page of DO-local deletes (and at most a fixed number of
// batched R2 deletes), judged by a time stored in the row itself, never by when an object was
// uploaded or a lifecycle rule (a restore re-uploads every object). A pass returns when it is
// next due: `now` while a page was full, the time its oldest kept row comes due, or undefined when
// nothing is left to expire. The DO's alarm runs every pass; `retain` skips one that isn't due
// yet and keeps the alarm set for the earliest.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";

import { isNamed } from "./crossed";

/** Make sure the alarm fires by `at`: an earlier alarm stays, a later one moves up. */
export async function alarmBy(
  storage: DurableObjectStorage,
  at: number,
): Promise<void> {
  const set = await storage.getAlarm();
  if (set === null || set > at) await storage.setAlarm(at);
}

// Due times live in `_retention`, made by each class's "retention" migration
// (migrations/retention/0001-due.sql); a class that runs passes lists it.
const rowOf = (sql: SqlStorage, pass: string): { due: number } | undefined =>
  sql
    .exec<{ due: number }>("SELECT due FROM _retention WHERE pass = ?", pass)
    .toArray()[0];

/**
 * How many times in a row each pass (or keyed work) in each object has failed, for its backoff. In
 * memory: no new column goes into an old class (the owner's rule, 2026-12-14), so an object that is
 * evicted starts a failing pass's backoff over at a minute, which is the flat retry it had before
 * at worst. A backoff that survives eviction belongs in each Domain's queue as it's rebuilt.
 */
const failCounts = new WeakMap<DurableObjectStorage, Map<string, number>>();

/** Count one more failure of `name` in this object; how many in a row now. */
function failedOnce(storage: DurableObjectStorage, name: string): number {
  const counts = failCounts.get(storage) ?? new Map<string, number>();
  failCounts.set(storage, counts);
  const n = (counts.get(name) ?? 0) + 1;
  counts.set(name, n);
  return n;
}

/** Forget `name`'s failures in this object: it succeeded. */
function clearFails(storage: DurableObjectStorage, name: string): void {
  failCounts.get(storage)?.delete(name);
}

/**
 * The passes running now in each object, with the soonest time a request asked for one while it
 * ran (retainBy): the pass's own answer could otherwise drop it. In memory: an object that dies
 * mid-pass has its alarm retried, and the pass then finds the work the request wrote.
 */
const running = new WeakMap<DurableObjectStorage, Map<string, number | null>>();

/** A failed pass's first retry: a minute. Each failure in a row doubles it, up to RETRY_MAX_MS. */
export const RETRY_FIRST_MS = 60_000;
/** The longest a failing pass waits for its next try: an hour. */
export const RETRY_MAX_MS = 3_600_000;

/**
 * How long work that has now failed `fails` times in a row waits before its next try: `baseMs`
 * (a minute), doubling with each failure, up to `capMs` (an hour). The one retry curve: work whose
 * dependency recovers sooner passes tighter bounds (a replication delivery: seconds to minutes).
 */
export const retryAfter = (
  fails: number,
  { baseMs = RETRY_FIRST_MS, capMs = RETRY_MAX_MS } = {},
): number => Math.min(baseMs * 2 ** Math.max(0, fails - 1), capMs);

/**
 * Run `pass` if it is due (or has never run), record when it's next due, and keep the alarm set
 * by then. Each pass stands alone: one that throws is logged and tried again later, backing off
 * (retryAfter: a minute, doubling to an hour) while it keeps failing, so a dependency that is down
 * delays only its own pass, and an alarm is never left unset with work still to do. A subrequest
 * budget overrun is a design error, not a fault: it propagates (matched by name, since it may
 * have crossed RPC: src/crossed.ts).
 *
 * A request that asks for the pass while it runs (retainBy, across the pass's awaits) is kept: the
 * pass's own answer never moves a sooner due time written meanwhile later, or deletes it
 * (program issues/do-retain-lost-wakeup.md).
 */
export async function retain(
  storage: DurableObjectStorage,
  name: string,
  now: number,
  pass: (now: number) => number | undefined | Promise<number | undefined>,
): Promise<void> {
  const sql = storage.sql;
  const before = rowOf(sql, name);
  if (before !== undefined && before.due > now)
    return alarmBy(storage, before.due);
  let next: number | undefined;
  const asks = running.get(storage) ?? new Map<string, number | null>();
  running.set(storage, asks);
  asks.set(name, null);
  try {
    next = await pass(now);
    clearFails(storage, name);
  } catch (e) {
    if (isNamed(e, "SubrequestBudgetExceeded")) {
      asks.delete(name);
      throw e;
    }
    const fails = failedOnce(storage, name);
    next = now + retryAfter(fails);
    console.error(
      `retention ${name} (failed ${fails} in a row, next try in ${Math.round(retryAfter(fails) / 1000)} s): ${(e as Error).message}`,
    );
  }
  // Asked for meanwhile (retainBy while it ran): the sooner of the two.
  const asked = asks.get(name) ?? null;
  asks.delete(name);
  if (asked !== null) next = next === undefined ? asked : Math.min(next, asked);
  if (next === undefined)
    sql.exec("DELETE FROM _retention WHERE pass = ?", name);
  else {
    sql.exec(
      "INSERT OR REPLACE INTO _retention (pass, due) VALUES (?, ?)",
      name,
      next,
    );
    await alarmBy(storage, next);
  }
}

/**
 * Say a pass will have work by `at` (a row was written that will expire then), unless it's
 * already due sooner. Cheap: one indexed read, and the alarm only when the due time moves up.
 * A pass that is failing keeps its count: its next failure still backs off.
 */
export async function retainBy(
  storage: DurableObjectStorage,
  name: string,
  at: number,
): Promise<void> {
  const asks = running.get(storage);
  if (asks?.has(name) === true) {
    const was = asks.get(name) ?? null;
    asks.set(name, was === null ? at : Math.min(was, at));
  }
  const due = rowOf(storage.sql, name)?.due;
  if (due !== undefined && due <= at) return;
  storage.sql.exec(
    "INSERT INTO _retention (pass, due) VALUES (?, ?) ON CONFLICT (pass) DO UPDATE SET due = excluded.due",
    name,
    at,
  );
  await alarmBy(storage, at);
}

/**
 * One page of a table's oldest rows, deleted while each is past `cutoff`. Rows are walked in
 * `key` order (the table's rowid or an indexed column) and the page stops at the first row
 * still inside the window, so it reads at most `page + 1` rows. `where` narrows the rows that
 * may go (unsent events stay). `before(through)` runs ahead of the deletes. Returns the last key
 * deleted (0 for none) and when to come back.
 */
export function prunePrefix(
  sql: SqlStorage,
  o: {
    table: string;
    key: string;
    time: string;
    where?: string | undefined;
    args?: unknown[] | undefined;
    keepAbove?: number | undefined;
    cutoff: number;
    keepMs: number;
    page: number;
    now: number;
    before?: ((through: number) => void) | undefined;
  },
): { through: number; next: number | undefined } {
  const where = o.where !== undefined ? ` WHERE ${o.where}` : "";
  const args = o.args ?? [];
  const rows = sql
    .exec<{ k: number; t: number }>(
      `SELECT ${o.key} AS k, ${o.time} AS t FROM ${o.table}${where} ORDER BY ${o.key} LIMIT ?`,
      ...args,
      o.page + 1,
    )
    .toArray();
  let through = 0;
  let n = 0;
  for (const r of rows) {
    if (
      n === o.page ||
      r.t >= o.cutoff ||
      (o.keepAbove !== undefined && r.k >= o.keepAbove)
    )
      break;
    through = r.k;
    n++;
  }
  // `before` writes what the deletes imply (a mirrored "gone through" mark) ahead of them, so a
  // copy that receives writes in order is never behind its own deletes.
  if (n > 0) {
    o.before?.(through);
    sql.exec(
      `DELETE FROM ${o.table} WHERE ${o.key} <= ?${o.where !== undefined ? ` AND ${o.where}` : ""}`,
      through,
      ...args,
    );
  }
  if (n === o.page) return { through, next: o.now };
  const rest = rows[n];
  return {
    through,
    next:
      rest !== undefined && (o.keepAbove === undefined || rest.k < o.keepAbove)
        ? rest.t + o.keepMs
        : undefined,
  };
}

/**
 * One page of rows whose `time` (a column or an indexed expression) is past `cutoff`, oldest
 * first: for tables where a row's time moves (a thread updated) or isn't in key order. Needs an
 * index on `time` (with `where`, a partial index on the same condition), so a page reads at most
 * `page` rows and the next due time is one index probe.
 */
export function pruneByTime(
  sql: SqlStorage,
  o: {
    table: string;
    time: string;
    where?: string | undefined;
    cutoff: number;
    keepMs: number;
    page: number;
    now: number;
  },
): number | undefined {
  const and = o.where !== undefined ? ` AND ${o.where}` : "";
  const gone = sql
    .exec(
      `DELETE FROM ${o.table} WHERE rowid IN (SELECT rowid FROM ${o.table} WHERE ${o.time} < ?${and} ORDER BY ${o.time} LIMIT ?) RETURNING 1`,
      o.cutoff,
      o.page,
    )
    .toArray().length;
  if (gone === o.page) return o.now;
  const oldest =
    sql
      .exec<{ t: number | null }>(
        `SELECT ${o.time} AS t FROM ${o.table} WHERE ${o.time} IS NOT NULL${and} ORDER BY ${o.time} LIMIT 1`,
      )
      .toArray()[0]?.t ?? null;
  return oldest === null ? undefined : oldest + o.keepMs;
}

/**
 * A pass the alarm runs every turn (not on a due time of its own), on its own: one that throws is
 * logged and skipped for a while, backing off like retain's (retryAfter), so a dependency that is
 * down delays only this pass, and the alarm comes back for it. Its first success clears the
 * backoff. A subrequest budget overrun propagates. Returns whether it ran and succeeded.
 */
export async function alone(
  storage: DurableObjectStorage,
  name: string,
  now: number,
  run: () => unknown,
): Promise<boolean> {
  if (backingOff(storage.sql, name, now)) {
    const due = rowOf(storage.sql, `alarm:${name}`)?.due;
    if (due !== undefined) await alarmBy(storage, due);
    return false;
  }
  try {
    await run();
  } catch (e) {
    if (isNamed(e, "SubrequestBudgetExceeded")) throw e;
    await failed(storage, name, now, e);
    return false;
  }
  succeeded(storage, name);
  return true;
}

/**
 * Note that the work named `name` (a pass, or one key of one: a source, a home) failed: it backs
 * off (retryAfter, by how many times in a row it has failed), and the alarm comes back for it.
 */
export async function failed(
  storage: DurableObjectStorage,
  name: string,
  now: number,
  e: unknown,
): Promise<void> {
  const key = `alarm:${name}`;
  const fails = failedOnce(storage, key);
  const due = now + retryAfter(fails);
  console.error(
    `alarm ${name} (failed ${fails} in a row, next try in ${Math.round(retryAfter(fails) / 1000)} s): ${e instanceof Error ? e.message : String(e)}`,
  );
  storage.sql.exec(
    "INSERT OR REPLACE INTO _retention (pass, due) VALUES (?, ?)",
    key,
    due,
  );
  await alarmBy(storage, due);
}

/** Note that the work named `name` succeeded: any backoff it had is cleared. */
export function succeeded(storage: DurableObjectStorage, name: string): void {
  clearFails(storage, `alarm:${name}`);
  storage.sql.exec("DELETE FROM _retention WHERE pass = ?", `alarm:${name}`);
}

/** Whether work named `name` is backing off after a failure (alone, failed). */
export function backingOff(
  sql: SqlStorage,
  name: string,
  now: number,
): boolean {
  const r = rowOf(sql, `alarm:${name}`);
  return r !== undefined && r.due > now;
}
