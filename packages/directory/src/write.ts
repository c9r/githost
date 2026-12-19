// The directory's writes (program design/directory.md): only its writers import this module
// (config/directory-writers.ts holds every import to that), and a write is always one batch, never
// statements run one after another or under Promise.all. Anything here that writes is a `Write`:
// what `write` runs, never what a read path (d1.ts's `query`, `batch`, `primary`) takes.
import {
  classify,
  newer,
  prepare,
  type Query,
  type Reads,
  type Rows,
} from "./d1.ts";

/** A statement that may write: what `write` takes, with reads, and no read path does. */
export type Write<T> = Query<T>;

/** The reasons `refusals`' named CHECKs know (migrations/directory/0001-directory.sql). */
export type Refusal = "upgrading" | "claimed" | "admission" | "stale";

/**
 * A precondition inside a write's batch: when `cond` (SQL) holds, insert `reason` into
 * `refusals`, whose named CHECK fails and rolls the whole batch back (D1 runs a batch as one
 * transaction), so the decision and the write it guards can't be split by another writer.
 */
export function refuse(
  reason: Refusal,
  cond: string,
  params: readonly unknown[] = [],
): Write<{ reason: string }[]> {
  // `cond` is SQL from a constant in code (never a value: those are bound in `params`).
  return {
    sql:
      "INSERT INTO refusals (reason) SELECT ? WHERE " +
      cond +
      " RETURNING reason",
    params: [reason, ...params],
  };
}

/** What a write needs: the request's Reads (its bookmark is recorded there) and the migrations this code expects. */
export interface Writer {
  readonly reads: Reads;
  /** How many migration files this code was written against (the schema guard). */
  readonly expected: number;
}

/**
 * A write: `qs` as one batch on the primary (one subrequest, one transaction), behind the schema
 * guard: it refuses ("upgrading") when D1 has fewer migrations recorded than this code expects, so
 * code deployed ahead of a failed migration can't write into the wrong shape. Its bookmark goes
 * on the request's Reads. Throws Refused or Conflict as `classify` says.
 */
export async function write<const Q extends readonly Query<unknown[]>[]>(
  w: Writer,
  qs: Q,
): Promise<Rows<Q>>;
export async function write(
  w: Writer,
  qs: readonly Query<unknown[]>[],
): Promise<unknown> {
  const s = w.reads.db.withSession("first-primary");
  const guard = refuse(
    "upgrading",
    "(SELECT count(*) FROM d1_migrations) < ?",
    [w.expected],
  );
  w.reads.writes++;
  try {
    const out = await s.batch([guard, ...qs].map((q) => prepare(s, q)));
    const b = s.getBookmark();
    if (b !== null) w.reads.wrote = newer(w.reads.wrote, b);
    warnIfLarge(out.at(-1)?.meta.size_after);
    return out.slice(1).map((x) => x.results);
  } catch (e) {
    throw classify(e);
  }
}

/**
 * The directory's split trigger: half of D1's 10 GB cap, so the split (registry-design.md, "If the
 * directory is split by key later") starts with room to run. Past it, writes warn, at most once a
 * day per isolate, from the size D1 reports with every result (no extra call).
 */
export const D1_SPLIT_BYTES = 5 * 1024 ** 3;
const DAY_MS = 86_400_000;
let warnedAt = 0;

function warnIfLarge(bytes: number | undefined): void {
  if (bytes === undefined || bytes < D1_SPLIT_BYTES) return;
  const now = Date.now();
  if (now - warnedAt < DAY_MS) return;
  warnedAt = now;
  console.warn(
    "storage: the directory holds " +
      String(bytes) +
      " bytes (past " +
      String(D1_SPLIT_BYTES) +
      "): plan its split",
  );
}
