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

/** Make sure the alarm fires by `at`: an earlier alarm stays, a later one moves up. */
export async function alarmBy(
  storage: DurableObjectStorage,
  at: number,
): Promise<void> {
  const set = await storage.getAlarm();
  if (set === null || set > at) await storage.setAlarm(at);
}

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

// Due times live in `_retention`, made by each class's "retention" migration
// (migrations/retention/0001-due.sql); a class that runs passes lists it.
const dueOf = (sql: SqlStorage, pass: string): number | undefined =>
  sql
    .exec<{ due: number }>("SELECT due FROM _retention WHERE pass = ?", pass)
    .toArray()[0]?.due;

/**
 * Run `pass` if it is due (or has never run), record when it's next due, and keep the alarm set
 * by then. A pass that throws is logged and tried again in a minute: an alarm must never be
 * left unset with rows still to expire.
 */
export async function retain(
  storage: DurableObjectStorage,
  name: string,
  now: number,
  pass: (now: number) => number | undefined | Promise<number | undefined>,
): Promise<void> {
  const sql = storage.sql;
  const due = dueOf(sql, name);
  if (due !== undefined && due > now) return alarmBy(storage, due);
  let next: number | undefined;
  try {
    next = await pass(now);
  } catch (e) {
    console.error(`retention ${name}: ${(e as Error).message}`);
    next = now + 60_000;
  }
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
 */
export async function retainBy(
  storage: DurableObjectStorage,
  name: string,
  at: number,
): Promise<void> {
  const due = dueOf(storage.sql, name);
  if (due !== undefined && due <= at) return;
  storage.sql.exec(
    "INSERT OR REPLACE INTO _retention (pass, due) VALUES (?, ?)",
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
