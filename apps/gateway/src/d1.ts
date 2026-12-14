// D1, read and written (program reads.md; projects/platform/notebooks/registry-design.md): queries
// built apart from running them (`Query<T>`, the owner's backend-d1 pattern), so a route that
// needs several runs one batch(), and a write is always one batch (`write`), never statements run
// one after another or under Promise.all.
//
// Every read goes through the request's session per database: `first-unconstrained` (any
// replica), or, when the client sent `x-githost-bookmark`, from that bookmark on (it sees what it
// wrote). A write runs on the primary and records its bookmark, so the response carries the
// newest bookmark the request saw or made, and a client that wants to read its own writes sends
// it back.

import { AsyncLocalStorage } from "node:async_hooks";
import type { D1Database, D1DatabaseSession } from "@cloudflare/workers-types";
import { d1Expected } from "./d1-schema";

/** A statement whose `results` are `T` (rows). */
export interface Query<T> {
  sql: string;
  params: unknown[];
  /** Type only. */
  readonly __rows?: T;
}

// One database since v0.2.0: the index's (DB_INDEX) went with the Index DO; its tenants hold that now.
export type Database = "accounts";
const BINDING = { accounts: "accounts" } as const satisfies Record<
  Database,
  string
>;
type D1Env = { [K in (typeof BINDING)[Database]]: D1Database };

export const BOOKMARK_HEADER = "x-githost-bookmark";

interface ReadCtx {
  /** Bookmarks the client sent, by database. */
  from: Partial<Record<Database, string>>;
  sessions: Map<Database, D1DatabaseSession>;
  /** Bookmarks of this request's writes, by database. */
  wrote: Partial<Record<Database, string>>;
  /** How many write batches this request made (tests/api's read audit: no read may write). */
  writes: number;
}
const als = new AsyncLocalStorage<ReadCtx>();

/** `accounts=<bookmark>`: the header, both ways (an older client's `index=` is ignored). */
function parse(h: string | null): Partial<Record<Database, string>> {
  const out: Partial<Record<Database, string>> = {};
  for (const part of (h ?? "").split(",")) {
    const [k, v] = part.trim().split("=");
    if (k === "accounts" && v !== undefined && /^[0-9a-f-]{1,200}$/i.test(v))
      out[k] = v;
  }
  return out;
}

/** Run a request with its read sessions; `bookmark()` after it gives the response header's value. */
export function withReads<T>(req: Request, fn: () => T): T {
  return als.run(
    {
      from: parse(req.headers.get(BOOKMARK_HEADER)),
      sessions: new Map(),
      wrote: {},
      writes: 0,
    },
    fn,
  );
}

/** The newest bookmark per database this request saw or made, for the response (null: none). */
export function bookmark(): string | null {
  const c = als.getStore();
  if (c === undefined) return null;
  const all: Partial<Record<Database, string>> = { ...c.from };
  for (const [db, s] of c.sessions) {
    const b = s.getBookmark();
    if (b !== null) all[db] = newer(all[db], b);
  }
  for (const [db, b] of Object.entries(c.wrote) as [Database, string][])
    all[db] = newer(all[db], b);
  const parts = Object.entries(all).map(([k, v]) => `${k}=${v}`);
  return parts.length > 0 ? parts.join(",") : null;
}

/** How many write batches this request has made so far (0 outside a request). */
export function writes(): number {
  return als.getStore()?.writes ?? 0;
}

/** Bookmarks order as strings (D1's are fixed-width hex). */
const newer = (a: string | undefined, b: string) =>
  a === undefined || b > a ? b : a;

/** Record a write's bookmark, so this response carries it. Null: the write gave none. */
export function wrote(db: Database, b: string | null): void {
  const c = als.getStore();
  if (c !== undefined && b !== null) c.wrote[db] = newer(c.wrote[db], b);
}

/** The session this request reads `db` through (outside a request: any replica). */
export function session(env: object, db: Database): D1DatabaseSession {
  const binding = (env as D1Env)[BINDING[db]];
  const c = als.getStore();
  if (c === undefined) return binding.withSession("first-unconstrained");
  let s = c.sessions.get(db);
  if (s === undefined) {
    // The client's bookmark, or this request's own write's: read at least that far.
    const from = c.wrote[db] ?? c.from[db];
    s = binding.withSession(from ?? "first-unconstrained");
    c.sessions.set(db, s);
  }
  return s;
}

/**
 * D1's migrations haven't run yet (a fresh local database before serve applies them), so the
 * tables aren't there: nothing has been written, and a read's answer is empty. Anything else is an
 * error. Writes never take this path: they fail closed (`write`).
 */
const notYet = (e: unknown) =>
  /no such table/i.test(e instanceof Error ? e.message : String(e));

const prepare = (s: D1DatabaseSession, q: Query<unknown>) =>
  s.prepare(q.sql).bind(...q.params);

/** One query: its rows (typed by the query, through D1's `all<R>()`). One subrequest. */
export async function query<R>(
  env: object,
  db: Database,
  q: Query<R[]>,
): Promise<R[]> {
  try {
    return (await prepare(session(env, db), q).all<R>()).results;
  } catch (e) {
    if (notYet(e)) return [];
    throw e;
  }
}

type Rows<Q> = { [K in keyof Q]: Q[K] extends Query<infer T> ? T : never };

/**
 * Several queries in one batch (one subrequest): each one's rows, in order. D1's batch<T> types
 * every result alike; the overload gives each query its own rows, as `query` does through all<R>.
 */
export async function batch<const Q extends readonly Query<unknown[]>[]>(
  env: object,
  db: Database,
  qs: Q,
): Promise<Rows<Q>>;
export async function batch(
  env: object,
  db: Database,
  qs: readonly Query<unknown[]>[],
): Promise<unknown> {
  if (qs.length === 0) return [];
  const s = session(env, db);
  try {
    return (await s.batch(qs.map((q) => prepare(s, q)))).map((r) => r.results);
  } catch (e) {
    if (notYet(e)) return qs.map(() => []);
    throw e;
  }
}

/**
 * A write's batch refused one of its own preconditions (`refuse`), so D1 rolled all of it back.
 * `upgrading`: D1's schema is older than this code's (the schema guard); answered 503.
 */
export class Refused extends Error {
  constructor(readonly reason: string) {
    super("refused: " + reason);
    // By name, as one thrown in a Durable Object arrives through its stub (src/crossed.ts).
    this.name = "Refused";
  }
}

/** A write's insert met a `UNIQUE` (named `table.column`, or an index's columns), so nothing was written. */
export class Conflict extends Error {
  constructor(readonly on: string) {
    super("conflict: " + on);
    this.name = "Conflict";
  }
}

/**
 * A precondition inside a write's batch: when `cond` (SQL) holds, insert `reason` into `refusals`,
 * whose named CHECK fails and rolls the whole batch back (D1 runs a batch as one transaction), so
 * the decision and the write it guards can't be split by another writer. Reasons are the CHECKs
 * migrations/d1-accounts/0012-direct.sql names.
 */
export function refuse(
  reason: "upgrading" | "claimed" | "admission" | "stale",
  cond: string,
  params: unknown[] = [],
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

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Only a refusal or a UNIQUE becomes something a caller answers (architect: map only the specific
 * constraint to a name conflict); every other error stays the error it is.
 */
function classify(e: unknown): unknown {
  const m = message(e);
  const r = /CHECK constraint failed: refused_(\w+)/.exec(m);
  if (r !== null) return new Refused(r[1]!);
  // No d1_migrations at all: the schema predates every file this code knows.
  if (/no such table: (d1_migrations|refusals)/i.test(m))
    return new Refused("upgrading");
  const u = /UNIQUE constraint failed: ([\w.]+(?:, [\w.]+)*)/.exec(m);
  if (u !== null) return new Conflict(u[1]!);
  return e;
}

/**
 * A write: `qs` as one batch on the primary (one subrequest, one transaction), behind the schema
 * guard: it refuses ("upgrading") when D1 has fewer migrations recorded than this code expects, so
 * code deployed ahead of a failed migration can't write into the wrong shape. Its bookmark goes on
 * the response, so the caller's next read sees it. Throws Refused or Conflict as `classify` says.
 */
export async function write<const Q extends readonly Query<unknown[]>[]>(
  env: object,
  db: Database,
  qs: Q,
): Promise<Rows<Q>>;
export async function write(
  env: object,
  db: Database,
  qs: readonly Query<unknown[]>[],
): Promise<unknown> {
  const s = (env as D1Env)[BINDING[db]].withSession("first-primary");
  const guard = refuse(
    "upgrading",
    "(SELECT count(*) FROM d1_migrations) < ?",
    [d1Expected(db)],
  );
  try {
    const c = als.getStore();
    if (c !== undefined) c.writes++;
    const out = await s.batch([guard, ...qs].map((q) => prepare(s, q)));
    wrote(db, s.getBookmark());
    warnIfLarge(db, out[out.length - 1]?.meta.size_after);
    return out.slice(1).map((r) => r.results);
  } catch (e) {
    throw classify(e);
  }
}

/**
 * The directory database's split trigger: half of D1's 10 GB cap, so the split (registry-design.md,
 * "The later split") starts with room to run. Past it, writes warn, at most once a day per isolate,
 * from the size D1 reports with every result (no extra call).
 */
export const D1_SPLIT_BYTES = 5 * 1024 ** 3;
const DAY_MS = 86_400_000;
let warnedAt = 0;

function warnIfLarge(db: Database, bytes: number | undefined): void {
  if (bytes === undefined || bytes < D1_SPLIT_BYTES) return;
  const now = Date.now();
  if (now - warnedAt < DAY_MS) return;
  warnedAt = now;
  console.warn(
    "storage: " +
      BINDING[db] +
      " holds " +
      String(bytes) +
      " bytes (past " +
      String(D1_SPLIT_BYTES) +
      "): plan its split",
  );
}

/**
 * Reads a write decides from (an account an earlier request may just have made): on the primary,
 * whatever the request's session, so a replica's lag can't hide it. One subrequest.
 */
export async function primary<const Q extends readonly Query<unknown[]>[]>(
  env: object,
  db: Database,
  qs: Q,
): Promise<Rows<Q>>;
export async function primary(
  env: object,
  db: Database,
  qs: readonly Query<unknown[]>[],
): Promise<unknown> {
  if (qs.length === 0) return [];
  const s = (env as D1Env)[BINDING[db]].withSession("first-primary");
  try {
    const out = await s.batch(qs.map((q) => prepare(s, q)));
    wrote(db, s.getBookmark());
    return out.map((r) => r.results);
  } catch (e) {
    if (notYet(e)) return qs.map(() => []);
    throw e;
  }
}
