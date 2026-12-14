// The tree mirror: the default branch's directories as DO SQL rows (migrations/tree/0001-mirror.sql),
// so a server-side commit (Repo.commitFiles) reads the ≤ depth directories on its paths and builds
// the new trees in wasm, with no engine call (program projects/platform/notebooks/conversations.md,
// "W as a product").
//
// The rows always describe one commit, `built_from`. They are only used while that is the branch's
// tip. A commit made here moves both in the same transaction. Anything else that moves the branch
// (a push the engine received, a merge, a branch rename) leaves the rows describing an older commit,
// and the alarm brings them up to date: one engine `tree-delta` page per pass, carrying only the
// directories that changed. Until then a commit asks the engine for its directories (`dirs`), one call.
//
// Large directories also keep their encoded tree (`tree_bytes`), so a commit splices one entry
// into it instead of reading and encoding every row.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Row } from "./commitwasm";

/** Directories this large keep their tree's bytes, cached the first time a commit reads them. */
export const BYTES_FROM = 1_000;
/** Rows per `tree-delta` page: one alarm pass applies at most this many. */
export const PAGE_ROWS = 5_000;

const get = (sql: SqlStorage, k: string): string | null =>
  sql
    .exec<{ v: string }>("SELECT v FROM tree_state WHERE k = ?", k)
    .toArray()[0]?.v ?? null;
const set = (sql: SqlStorage, k: string, v: string | null): void => {
  if (v === null) sql.exec("DELETE FROM tree_state WHERE k = ?", k);
  else sql.exec("INSERT OR REPLACE INTO tree_state VALUES (?, ?)", k, v);
};

/** Whether the rows describe `tip` of `ref`, so a commit on it can read them. */
export function current(sql: SqlStorage, ref: string, tip: string): boolean {
  return (
    get(sql, "ref") === ref &&
    get(sql, "built_from") === tip &&
    get(sql, "target") === null
  );
}

/**
 * Keep a mirror of `ref` from now on. A repository gets one with its first server-side commit,
 * so repositories nobody edits this way cost nothing. Returns whether it was newly enabled.
 */
export function enable(sql: SqlStorage, ref: string): boolean {
  if (get(sql, "ref") !== null) return false;
  set(sql, "ref", ref);
  return true;
}

/** Whether the mirror is kept, and stale: the alarm has a pass to run. */
export function stale(
  sql: SqlStorage,
  ref: string | null,
  tip: string | null,
): boolean {
  const kept = get(sql, "ref");
  return (
    kept !== null &&
    (kept !== ref ||
      get(sql, "built_from") !== tip ||
      get(sql, "target") !== null)
  );
}

/** Every prefix directory of each path's directory, the root ("") first. */
export function dirsOn(paths: string[]): string[] {
  const out = new Set<string>([""]);
  for (const p of paths) {
    const parts = p.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++)
      out.add(parts.slice(0, i).join("/"));
  }
  return [...out];
}

/**
 * The mirror's rows for `dirs`. A directory with cached bytes comes back as `raw` and its rows
 * aren't read. A directory with no rows doesn't exist and is left out. A large one read as rows
 * is returned in `cache`, to have its bytes stored once they are encoded.
 */
export function read(
  sql: SqlStorage,
  dirs: string[],
): {
  dirs: Record<string, Row[]>;
  raw: Record<string, Uint8Array>;
  cache: string[];
} {
  const out: Record<string, Row[]> = {};
  const raw: Record<string, Uint8Array> = {};
  const cache: string[] = [];
  for (const d of dirs) {
    const b = sql
      .exec<{ data: ArrayBuffer }>(
        "SELECT data FROM tree_bytes WHERE dir = ?",
        d,
      )
      .toArray()[0];
    if (b !== undefined) {
      raw[d] = new Uint8Array(b.data);
      continue;
    }
    const rows = sql
      .exec<{ name: string; mode: number; oid: string }>(
        "SELECT name, mode, oid FROM tree_rows WHERE dir = ?",
        d,
      )
      .toArray();
    if (rows.length === 0) continue;
    out[d] = rows.map((r) => [r.name, r.mode, r.oid]);
    if (rows.length >= BYTES_FROM) cache.push(d);
  }
  return { dirs: out, raw, cache };
}

/** Store a large directory's encoded tree (the one the rows describe now). */
export function cacheBytes(
  sql: SqlStorage,
  dir: string,
  data: Uint8Array,
): void {
  sql.exec("INSERT OR REPLACE INTO tree_bytes VALUES (?, ?)", dir, data);
}

/**
 * A commit made on the mirrored tip: its row changes, the new bytes of spliced directories, and
 * the new `built_from`. Inside the commit's transaction.
 */
export function advance(
  sql: SqlStorage,
  commit: string,
  upserts: [string, string, number, string][],
  removes: [string, string][],
  trees: Record<string, Uint8Array>,
): void {
  for (const [d, n] of removes) {
    sql.exec("DELETE FROM tree_rows WHERE dir = ? AND name = ?", d, n);
    // A removed directory (emptied by the commit) loses its cached bytes too.
    sql.exec(
      "DELETE FROM tree_bytes WHERE dir = ?",
      d === "" ? n : `${d}/${n}`,
    );
  }
  for (const [d, n, m, o] of upserts)
    sql.exec(
      "INSERT OR REPLACE INTO tree_rows VALUES (?, ?, ?, ?)",
      d,
      n,
      m,
      o,
    );
  for (const [d, b] of Object.entries(trees)) cacheBytes(sql, d, b);
  set(sql, "built_from", commit);
}

/** What the alarm's pass should ask the engine next, or null when the mirror is current. */
export function due(
  sql: SqlStorage,
  ref: string | null,
  tip: string | null,
): { from: string | null; to: string; after: string | null } | null {
  const kept = get(sql, "ref");
  if (kept === null) return null;
  if (kept !== ref) {
    // The default branch changed (or there is none any more): start over on the new one.
    sql.exec("DELETE FROM tree_rows");
    sql.exec("DELETE FROM tree_bytes");
    sql.exec("DELETE FROM tree_state");
    if (ref !== null) set(sql, "ref", ref);
  }
  if (ref === null || tip === null) return null;
  const built = get(sql, "built_from");
  let target = get(sql, "target");
  if (target === null) {
    if (built === tip) return null;
    target = tip;
    set(sql, "target", target);
  }
  // A rebuild in progress finishes at its own target, so its rows never mix two deltas; the next
  // pass starts from there toward the newer tip.
  return { from: built, to: target, after: get(sql, "next") };
}

/** Apply one `tree-delta` page. Returns whether the rebuild reached its target. */
export function applyPage(
  sql: SqlStorage,
  dirs: [string, Row[] | null][],
  next: string | null,
): boolean {
  for (const [d, rows] of dirs) {
    sql.exec("DELETE FROM tree_rows WHERE dir = ?", d);
    sql.exec("DELETE FROM tree_bytes WHERE dir = ?", d);
    for (const [n, m, o] of rows ?? [])
      sql.exec("INSERT INTO tree_rows VALUES (?, ?, ?, ?)", d, n, m, o);
  }
  if (next !== null) {
    set(sql, "next", next);
    return false;
  }
  set(sql, "built_from", get(sql, "target"));
  set(sql, "target", null);
  set(sql, "next", null);
  return true;
}

/** For tests and the bench: the mirror's state. */
export function stats(sql: SqlStorage): {
  ref: string | null;
  built_from: string | null;
  target: string | null;
  rows: number;
  bytes_dirs: number;
} {
  return {
    ref: get(sql, "ref"),
    built_from: get(sql, "built_from"),
    target: get(sql, "target"),
    rows: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tree_rows").one()
      .n,
    bytes_dirs: sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM tree_bytes")
      .one().n,
  };
}
