// Reads from the D1 read copies (program reads.md): queries built apart from running them
// (`Query<T>`, the owner's backend-d1 pattern), so a route that needs several runs one batch().
//
// Every read goes through the request's session per database: `first-unconstrained` (any
// replica), or, when the client sent `x-githost-bookmark`, from that bookmark on (it sees what it
// wrote). The response carries the newest bookmark the request saw or made, so a client that
// wants to read its own writes sends it back. Writes never come here: they go to the writer DO,
// which mirrors (src/mirror.ts) and returns its bookmark for `wrote()`.

import type { D1Database, D1DatabaseSession } from "@cloudflare/workers-types";
import { AsyncLocalStorage } from "node:async_hooks";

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
  /** Bookmarks of this request's writes (from the writer DOs), by database. */
  wrote: Partial<Record<Database, string>>;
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

/** Bookmarks order as strings (D1's are fixed-width hex). */
const newer = (a: string | undefined, b: string) =>
  a === undefined || b > a ? b : a;

/**
 * Record a write's bookmark (a writer DO's answer), so this response carries it. Null: the write
 * gave no bookmark (no drain of it reached D1: nothing to send, or the alarm retries it).
 */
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
 * The writer DO hasn't started since D1 was created, so the tables aren't there yet: nothing has
 * been written, and the answer is empty (src/d1migrate.ts). Anything else is an error.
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
