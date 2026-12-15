// D1, read and written (program design/directory.md): queries built apart from running them
// (`Query<T>`, the owner's backend-d1 pattern), so a caller that needs several runs one batch,
// and a write is always one batch (`write`), never statements run one after another or under
// Promise.all.
//
// A request's reads go through one `Reads` per database: a session from the client's bookmark
// (it sees what it wrote), else any replica. A write runs on the primary and records its
// bookmark there, so the front answers with the newest bookmark the request saw or made. There's
// no ambient state: a Worker makes a Reads per request and passes it down.

/**
 * The part of D1's binding this module uses (a D1Database satisfies it), so tests can run the
 * same queries on SQLite with no Workers runtime.
 */
export interface D1Like {
  withSession(constraintOrBookmark?: string): D1SessionLike;
}

export interface D1SessionLike {
  prepare(sql: string): D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<D1ResultLike[]>;
  getBookmark(): string | null;
}

export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  all<T>(): Promise<{ results: T[] }>;
}

export interface D1ResultLike {
  results: unknown[];
  meta: { size_after?: number | undefined };
}

/** A statement whose `results` are `T` (rows). */
export interface Query<T> {
  readonly sql: string;
  readonly params: readonly unknown[];
  /** Type only. */
  readonly __rows?: T | undefined;
}

/** Each query's rows, in order. */
export type Rows<Q> = {
  [K in keyof Q]: Q[K] extends Query<infer T> ? T : never;
};

/** A request's reads of one database, and what it wrote there. */
export interface Reads {
  readonly db: D1Like;
  /** The bookmark the client sent, if any. */
  readonly from: string | undefined;
  session: D1SessionLike | undefined;
  /** The newest bookmark of this request's writes. */
  wrote: string | undefined;
  /** How many write batches this request made (the read audit: no GET may write). */
  writes: number;
}

/** The header that carries bookmarks both ways: `<database>=<bookmark>`, comma-separated. */
export const BOOKMARK_HEADER = "x-githost-bookmark";

/** A request's Reads of `db`, from the bookmark the client sent for it (validated, else none). */
export function reads(db: D1Like, from?: string): Reads {
  const ok = from !== undefined && /^[0-9a-f-]{1,200}$/i.test(from);
  return {
    db,
    from: ok ? from : undefined,
    session: undefined,
    wrote: undefined,
    writes: 0,
  };
}

/** Bookmarks order as strings (D1's are fixed-width hex). */
const newer = (a: string | undefined, b: string): string =>
  a === undefined || b > a ? b : a;

/** The newest bookmark this request saw or made, for the response; undefined for none. */
export function bookmark(r: Reads): string | undefined {
  let b = r.from;
  const s = r.session?.getBookmark() ?? null;
  if (s !== null) b = newer(b, s);
  if (r.wrote !== undefined) b = newer(b, r.wrote);
  return b;
}

/** The session the request reads through: from its own write's bookmark, the client's, or any replica. */
function session(r: Reads): D1SessionLike {
  if (r.session === undefined)
    r.session = r.db.withSession(r.wrote ?? r.from ?? "first-unconstrained");
  return r.session;
}

const prepare = (s: D1SessionLike, q: Query<unknown>): D1StatementLike =>
  s.prepare(q.sql).bind(...q.params);

/** One query: its rows. One subrequest. */
export async function query<R>(r: Reads, q: Query<R[]>): Promise<R[]> {
  return (await prepare(session(r), q).all<R>()).results;
}

/** Several queries in one batch: each one's rows, in order. One subrequest. */
export async function batch<const Q extends readonly Query<unknown[]>[]>(
  r: Reads,
  qs: Q,
): Promise<Rows<Q>>;
export async function batch(
  r: Reads,
  qs: readonly Query<unknown[]>[],
): Promise<unknown> {
  if (qs.length === 0) return [];
  const s = session(r);
  return (await s.batch(qs.map((q) => prepare(s, q)))).map((x) => x.results);
}

/**
 * A write's batch refused one of its own preconditions (`refuse`), so D1 rolled all of it back.
 * `upgrading`: D1's schema is older than this code's (the schema guard), answered 503.
 */
export class Refused extends Error {
  override name = "Refused";
  readonly reason: string;
  constructor(reason: string) {
    super("refused: " + reason);
    this.reason = reason;
  }
}

/** A write's insert met a `UNIQUE` (named `table.column`, or an index's columns), so nothing was written. */
export class Conflict extends Error {
  override name = "Conflict";
  readonly on: string;
  constructor(on: string) {
    super("conflict: " + on);
    this.on = on;
  }
}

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
): Query<{ reason: string }[]> {
  // `cond` is SQL from a constant in code (never a value: those are bound in `params`).
  return {
    sql:
      "INSERT INTO refusals (reason) SELECT ? WHERE " +
      cond +
      " RETURNING reason",
    params: [reason, ...params],
  };
}

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/**
 * Only a refusal or a UNIQUE becomes something a caller answers (architect: map only the specific
 * constraint to a name conflict); every other error stays the error it is.
 */
export function classify(e: unknown): unknown {
  const m = message(e);
  const r = /CHECK constraint failed: refused_(\w+)/.exec(m);
  if (r?.[1] !== undefined) return new Refused(r[1]);
  // No d1_migrations at all: the schema predates every file this code knows.
  if (/no such table: (d1_migrations|refusals)/i.test(m))
    return new Refused("upgrading");
  const u = /UNIQUE constraint failed: ([\w.]+(?:, [\w.]+)*)/.exec(m);
  if (u?.[1] !== undefined) return new Conflict(u[1]);
  return e;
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
 * Reads a write decides from (an account an earlier request may just have made): on the primary,
 * whatever the request's session, so a replica's lag can't hide it. One subrequest.
 */
export async function primary<const Q extends readonly Query<unknown[]>[]>(
  r: Reads,
  qs: Q,
): Promise<Rows<Q>>;
export async function primary(
  r: Reads,
  qs: readonly Query<unknown[]>[],
): Promise<unknown> {
  if (qs.length === 0) return [];
  const s = r.db.withSession("first-primary");
  const out = await s.batch(qs.map((q) => prepare(s, q)));
  const b = s.getBookmark();
  if (b !== null) r.wrote = newer(r.wrote, b);
  return out.map((x) => x.results);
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
