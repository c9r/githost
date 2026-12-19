// D1, read (program design/directory.md): queries built apart from running them (`Query<T>`, the
// owner's backend-d1 pattern), so a caller that needs several runs one batch. What a request reads
// through (`query`, `batch`, `primary`) takes only `Read`s, which `read` makes from one SELECT, so a
// write can't go through a read path. Writing is write.ts's, which only the writers may import.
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
  /**
   * `readOnly`: the batch only reads. D1 doesn't take it (its batch has one parameter, and an extra
   * argument changes nothing); the tests' SQLite runs such a batch under `PRAGMA query_only`, so a
   * write that got past the types fails there.
   */
  batch(
    statements: D1StatementLike[],
    options?: { readonly readOnly?: boolean },
  ): Promise<D1ResultLike[]>;
  getBookmark(): string | null;
}

export interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  all<T>(): Promise<{ results: T[] }>;
}

export interface D1ResultLike {
  results: unknown[];
  meta: { size_after?: number | undefined; rows_written?: number | undefined };
}

/** A statement whose `results` are `T` (rows). */
export interface Query<T> {
  readonly sql: string;
  readonly params: readonly unknown[];
  /** Type only. */
  readonly __rows?: T | undefined;
}

/**
 * Only `read` makes one, and this module doesn't export it, so no other module can name the brand.
 * (A type assertion could still claim it from outside the package: config/check.ts refuses those.)
 */
declare const READ: unique symbol;

/**
 * A statement that only reads: what a request's reads (`query`, `batch`) and `primary` take, so a
 * write passed to them doesn't compile. Made only by `read`, which refuses SQL that isn't one SELECT.
 * A write's batch (`write`) takes reads too.
 */
export interface Read<T> extends Query<T> {
  readonly [READ]: true;
}

/**
 * Comments and quoted text blanked out (`'…'`, `"…"`, `` `…` ``, `[…]`, `--`, `/* *\/`), so
 * keywords and punctuation inside them don't count. Quotes doubled inside are part of the text.
 */
function codeOnly(sql: string): string {
  return sql.replace(
    /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g,
    " ",
  );
}

/** Where the parenthesized group opening at `open` closes, or -1. */
function closing(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

/**
 * Why `sql` isn't one statement that only reads, or undefined when it is. The first keyword must be
 * SELECT, past a WITH's common table expressions (SQLite takes `WITH … INSERT`, `… UPDATE` and
 * `… DELETE`), and nothing may follow its end but a `;`.
 */
export function notARead(sql: string): string | undefined {
  const code = codeOnly(sql).trim().replace(/;\s*$/, "");
  if (code.includes(";")) return "more than one statement";
  let at = 0;
  const word = (): string => {
    const m = /^\s*([A-Za-z_]+)/.exec(code.slice(at));
    if (m === null) return "";
    at += m[0].length;
    return (m[1] ?? "").toUpperCase();
  };
  let first = word();
  if (first === "WITH") {
    if (/^\s*RECURSIVE\b/i.test(code.slice(at))) word();
    // Each `name [(columns)] AS [NOT] [MATERIALIZED] (select)`, comma-separated.
    for (;;) {
      const open = code.indexOf("(", at);
      const as = code.slice(at).search(/\bAS\b/i);
      if (open === -1 || as === -1)
        return "a WITH that isn't followed by a statement";
      // A column list before AS: past it to the AS, then to the body's parenthesis.
      const body = code.indexOf("(", at + as);
      if (body === -1) return "a WITH that isn't followed by a statement";
      const end = closing(code, body);
      if (end === -1) return "unbalanced parentheses";
      at = end + 1;
      if (/^\s*,/.test(code.slice(at))) at = code.indexOf(",", at) + 1;
      else break;
    }
    first = word();
  }
  return first === "SELECT"
    ? undefined
    : `it starts ${first === "" ? "with no keyword" : first}, not SELECT`;
}

/**
 * A statement that only reads (`Read`): `sql` must be one SELECT, else this throws at once, where
 * the statement is built, whatever path it would have taken.
 */
export function read<T>(sql: string, params: readonly unknown[] = []): Read<T> {
  const why = notARead(sql);
  if (why !== undefined)
    throw new Error(
      "directory: not a read (" + why + "): " + sql.slice(0, 120),
    );
  return { sql, params } as Read<T>;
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
export const newer = (a: string | undefined, b: string): string =>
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

export const prepare = (s: D1SessionLike, q: Query<unknown>): D1StatementLike =>
  s.prepare(q.sql).bind(...q.params);

const READ_ONLY = { readOnly: true } as const;

/** One read: its rows. One subrequest. */
export async function query<R>(r: Reads, q: Read<R[]>): Promise<R[]> {
  return (await batch(r, [q] as const))[0];
}

/**
 * Whether a read batch that reports rows written throws, or only logs. Logs for now: nobody has seen
 * what D1 reports as rows_written for a SELECT that builds a temporary b-tree (an ORDER BY without an
 * index) or a MATERIALIZED CTE, and if it counts those, throwing would refuse good reads in
 * production, which the tests' SQLite can't show. Turn it on once a deploy's logs have no "a read
 * wrote rows" line (githost/githost#305). The tests' SQLite refuses such a write either way
 * (`PRAGMA query_only`).
 */
const THROW_ON_READ_WRITES = false;

/**
 * Below the types: a read batch that wrote anything is logged, with its SQL, so a write that got past
 * `read`'s check is seen the first time it runs (D1 reports rows written with each result), and
 * throws once THROW_ON_READ_WRITES is on.
 */
export function readOnly(
  out: readonly D1ResultLike[],
  qs: readonly Query<unknown>[],
  throwing = THROW_ON_READ_WRITES,
): void {
  const i = out.findIndex((x) => (x.meta.rows_written ?? 0) > 0);
  if (i === -1) return;
  const sql = (qs[i]?.sql ?? "").slice(0, 120);
  const n = String(out[i]?.meta.rows_written ?? 0);
  console.error("directory: a read wrote rows (" + n + "): " + sql);
  if (throwing) throw new Error("directory: a read wrote rows: " + sql);
}

/** Several reads in one batch: each one's rows, in order. One subrequest. */
export async function batch<const Q extends readonly Read<unknown[]>[]>(
  r: Reads,
  qs: Q,
): Promise<Rows<Q>>;
export async function batch(
  r: Reads,
  qs: readonly Read<unknown[]>[],
): Promise<unknown> {
  if (qs.length === 0) return [];
  const s = session(r);
  const out = await s.batch(
    qs.map((q) => prepare(s, q)),
    READ_ONLY,
  );
  readOnly(out, qs);
  return out.map((x) => x.results);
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

/**
 * Reads a write decides from (an account an earlier request may just have made): on the primary,
 * whatever the request's session, so a replica's lag can't hide it. One subrequest.
 */
export async function primary<const Q extends readonly Read<unknown[]>[]>(
  r: Reads,
  qs: Q,
): Promise<Rows<Q>>;
export async function primary(
  r: Reads,
  qs: readonly Read<unknown[]>[],
): Promise<unknown> {
  if (qs.length === 0) return [];
  const s = r.db.withSession("first-primary");
  const out = await s.batch(
    qs.map((q) => prepare(s, q)),
    READ_ONLY,
  );
  readOnly(out, qs);
  const b = s.getBookmark();
  if (b !== null) r.wrote = newer(r.wrote, b);
  return out.map((x) => x.results);
}
