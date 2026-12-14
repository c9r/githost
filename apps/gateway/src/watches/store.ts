// Watches (docs/api/record.md "Watches"; program projects/collab/notebooks/watches.md): a principal
// asks to hear when someone else changes paths it depends on (AGENTS.md, a plan, a status) on one
// ref, without polling the log.
//
// - A watch is up to WATCH_GLOBS path globs on one ref (the default branch unless named), stored
//   here in the Repo DO and indexed by each glob's literal directory prefix (watch_globs).
// - A push's ref update writes one watch_pending row when the ref has any watch (inside its
//   transaction: a point read and a write, no subrequest). Its paths are what the push changed
//   against the old tip: the engine's paths plus the ones it set back to the default branch's
//   (overlap.rs `reverted`), a server-side commit's edits, or a merged pull request's paths.
// - The alarm's watch step matches each pending row against the index in local SQL (one lookup
//   over the changed paths' ancestors) and emits `collab.watch` events through the outbox the
//   alarm flushes anyway, ≤ WATCH_PAGE watches each (the notify consumer's per-event cap). The
//   pusher's own watches are skipped: your own commits never ring.
// - Each matched watch is one participant with its own thread (`watch:<id>`). The watcher's
//   Inbox DO decides whether it rings (events/inbox.ts deliver): a new or read thread turns
//   unread; an unread one only widens its range and paths, keeping its time. So a watch rings
//   once and then holds until its thread is read, whatever marks it read (PATCH thread, PUT
//   /notifications), with no read-back to this DO.
// - Reordering is quiet: an issue file (the record's issue index) whose change touched only the
//   board's order key (`board.order`, e.g. rank) rings no watch, so a board drag that reorders
//   cards is heard by nobody, while a move to another column rings as any edit does. The step
//   waits (≤ QUIET_WAIT_MS) for the index to read the push, which tells it which keys changed.
//   An issue file whose change touched no value (front matter reformatted) is quiet too.
// - A change set back is no change: a pending row keeps each path's blob before and after (the
//   engine's overlap walk, or a server-side commit's directory rows), and each watcher's delivery
//   carries them as facets (watchFacets). The Inbox's settle compare (events/slots.ts) then sees
//   a file edited and edited back as it was, and names only the files that still differ.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Emit, Pusher } from "../overlap/store";
import { hasIssueFiles, issuesTip, reorderedOnly } from "../repo/record";
import { ZERO_ID } from "../wire";

/** Globs one watch holds at most. */
export const WATCH_GLOBS = 10;
/** Globs one repository holds at most, over every watcher: the bound on one match. */
export const REPO_GLOBS = 1000;
/** Watches one event notifies at most: the notify consumer's per-event cap (events/notify.ts PER_EVENT). */
export const WATCH_PAGE = 50;
/** Changed paths a pending row keeps (the engine reports ≤ 200 per tip, and ≤ 200 reverted). */
const PENDING_PATHS = 400;
/** Matched paths one notification names; the rest are counted. */
export const NAMED_PATHS = 5;
/** Pending rows one watch step pages (one event each). */
const STEP_ROWS = 4;
/** How long a push of issue files waits for the issue index to read it before ringing anyway. */
export const QUIET_WAIT_MS = 30_000;
/** A watch's id: what the caller names it by in the URL. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type Watch = {
  id: string;
  /** A full ref, or null for the default branch. */
  ref: string | null;
  paths: string[];
  created_at: number;
  updated_at: number;
};

type Row = {
  login: string;
  id: string;
  ref: string;
  paths: string;
  created_at: number;
  updated_at: number;
};

const watchOf = (r: Row): Watch => ({
  id: r.id,
  ref: r.ref === "" ? null : r.ref,
  paths: JSON.parse(r.paths) as string[],
  created_at: r.created_at,
  updated_at: r.updated_at,
});

export const validId = (id: string): boolean => ID.test(id);

// A path glob, rooted at the repository's top: `*` and `?` stay within a directory, `**` as a
// whole segment spans any number of them (so `**` then `/AGENTS.md` is every AGENTS.md, the top
// one included), and a trailing `/` means everything under that directory. Null when it can't be one.
export function normalizeGlob(g: unknown): string | null {
  if (typeof g !== "string") return null;
  let s = g.trim().replace(/^\/+/, "");
  if (s.endsWith("/")) s = `${s}**`;
  if (s === "" || s.length > 256 || /[\0\\\n\r]/.test(s)) return null;
  const parts = s.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
  if (parts.some((p) => p.includes("**") && p !== "**")) return null;
  return s;
}

const wild = (seg: string) => /[*?]/.test(seg);

/** The index key: the glob's leading directories without a wildcard ("a/b/"), or the whole glob if it has none. */
export function prefixOf(glob: string): string {
  const parts = glob.split("/");
  const i = parts.findIndex(wild);
  if (i < 0) return glob;
  return parts
    .slice(0, i)
    .map((p) => `${p}/`)
    .join("");
}

/** The index keys a path could be found under: "", each ancestor directory with its slash, and the path itself. */
export function keysOf(path: string): string[] {
  const parts = path.split("/");
  const out = [""];
  let acc = "";
  for (const p of parts.slice(0, -1)) {
    acc += `${p}/`;
    out.push(acc);
  }
  out.push(path);
  return out;
}

const compiled = new Map<string, RegExp>();

/** Whether `path` matches `glob` (normalizeGlob's form). */
export function matches(glob: string, path: string): boolean {
  let re = compiled.get(glob);
  if (re === undefined) {
    const parts = glob.split("/");
    let src = "";
    parts.forEach((p, i) => {
      const last = i === parts.length - 1;
      if (p === "**") {
        // Any number of whole directories (zero included); last, anything below.
        src += last ? ".*" : "(?:[^/]+/)*";
        return;
      }
      src +=
        p
          .split(/([*?])/)
          .map((t) =>
            t === "*"
              ? "[^/]*"
              : t === "?"
                ? "[^/]"
                : t.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
          )
          .join("") + (last ? "" : "/");
    });
    // "a/**" also matches everything under a/, not a itself: `.*` after "a/" needs one character.
    if (glob.endsWith("/**") && parts.length > 1)
      src = src.replace(/\.\*$/, ".+");
    re = new RegExp(`^${src}$`);
    if (compiled.size > 2000) compiled.clear();
    compiled.set(glob, re);
  }
  return re.test(path);
}

/** A ref as the API names it: a branch, or a whole ref; "" and null mean the default branch. */
export function fullRef(r: string | null | undefined): string {
  if (r === undefined || r === null || r === "") return "";
  return r.startsWith("refs/") ? r : `refs/heads/${r}`;
}

export type PutResult =
  | { ok: Watch; created: boolean }
  | { error: string; status: number };

/** PUT a watch: replaces the one of that id. Refused past REPO_GLOBS globs in the repository. A few statements. */
export function put(
  sql: SqlStorage,
  login: string,
  id: string,
  ref: string,
  paths: readonly string[],
  now: number,
): PutResult {
  const who = login.toLowerCase();
  const had = sql
    .exec<Row>("SELECT * FROM watches WHERE login = ? AND id = ?", who, id)
    .toArray()[0];
  const total = sql
    .exec<{ n: number }>("SELECT COUNT(*) AS n FROM watch_globs")
    .one().n;
  const mine =
    had !== undefined ? (JSON.parse(had.paths) as string[]).length : 0;
  if (total - mine + paths.length > REPO_GLOBS)
    return {
      error: `this repository has ${REPO_GLOBS} watched paths, the most it keeps; remove a watch first`,
      status: 422,
    };
  sql.exec("DELETE FROM watch_globs WHERE login = ? AND id = ?", who, id);
  for (const g of new Set(paths))
    sql.exec(
      "INSERT INTO watch_globs (login, id, ref, prefix, glob) VALUES (?, ?, ?, ?, ?)",
      who,
      id,
      ref,
      prefixOf(g),
      g,
    );
  const created_at = had?.created_at ?? now;
  sql.exec(
    "INSERT OR REPLACE INTO watches (login, id, ref, paths, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    who,
    id,
    ref,
    JSON.stringify(paths),
    created_at,
    now,
  );
  return {
    ok: {
      id,
      ref: ref === "" ? null : ref,
      paths: [...paths],
      created_at,
      updated_at: now,
    },
    created: had === undefined,
  };
}

/** DELETE a watch. Whether it was there. */
export function remove(sql: SqlStorage, login: string, id: string): boolean {
  const who = login.toLowerCase();
  sql.exec("DELETE FROM watch_globs WHERE login = ? AND id = ?", who, id);
  return (
    sql.exec("DELETE FROM watches WHERE login = ? AND id = ?", who, id)
      .rowsWritten > 0
  );
}

/** One watch of `login`'s here, or undefined. */
export function get(
  sql: SqlStorage,
  login: string,
  id: string,
): Watch | undefined {
  const r = sql
    .exec<Row>(
      "SELECT * FROM watches WHERE login = ? AND id = ?",
      login.toLowerCase(),
      id,
    )
    .toArray()[0];
  return r !== undefined ? watchOf(r) : undefined;
}

/** `login`'s watches here (≤ REPO_GLOBS rows: each watch has at least one glob). */
export function mine(sql: SqlStorage, login: string): Watch[] {
  return sql
    .exec<Row>(
      "SELECT * FROM watches WHERE login = ? ORDER BY id LIMIT ?",
      login.toLowerCase(),
      REPO_GLOBS,
    )
    .toArray()
    .map(watchOf);
}

/**
 * At a ref update, inside its transaction: one pending row when anyone watches `ref` (by name,
 * or as the default branch, `head`). Two indexed point reads; nothing written otherwise.
 */
export function pend(
  sql: SqlStorage,
  p: Pusher,
  ref: string,
  head: string | null,
  before: string,
  oid: string,
  paths: readonly string[] | null,
  now: number,
  oids: Record<string, [string, string]> | undefined,
): boolean {
  if (oid === ZERO_ID || paths === null || paths.length === 0) return false;
  const keys = ref === head ? [ref, ""] : [ref];
  let wrote = false;
  for (const k of keys) {
    if (
      sql.exec("SELECT 1 FROM watch_globs WHERE ref = ? LIMIT 1", k).toArray()
        .length === 0
    )
      continue;
    sql.exec(
      "INSERT INTO watch_pending (ref, watch_ref, before, oid, paths, actor, at, oids, log_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) FROM ref_log WHERE ref = ?))",
      ref,
      k,
      before,
      oid,
      JSON.stringify([...new Set(paths)].sort().slice(0, PENDING_PATHS)),
      JSON.stringify({
        name: p.name,
        kind: p.kind,
        id: p.id ?? null,
        owner: p.owner ?? null,
      }),
      now,
      oids !== undefined ? JSON.stringify(oids) : null,
      ref,
    );
    wrote = true;
  }
  return wrote;
}

/** Work for the watch step is waiting (one read of a usually empty table). */
export function due(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM watch_pending LIMIT 1").toArray().length > 0;
}

type Pending = {
  seq: number;
  ref: string;
  watch_ref: string;
  before: string;
  oid: string;
  paths: string;
  actor: string;
  after: string;
  page: number;
  at: number;
  log_seq: number;
  oids: string | null;
};

/** Matched paths a watcher's delivery values one by one; the rest share one digest. */
export const FACET_PATHS = NAMED_PATHS;

/**
 * What one watch's match says of the files (events/slots.ts facets): each of its first
 * FACET_PATHS paths, `path:<path>`, valued by its blob, and the rest as one `rest` digest of
 * their blobs. So a file set back as it was, by a later push in the same settle, compares equal
 * and rings nothing. A path whose blobs the push didn't say (a server-side commit, a merged pull
 * request) values the range instead, by commit, so it rings as any change does.
 */
export function watchFacets(
  paths: readonly string[],
  oids: Record<string, [string, string]> | undefined,
  before: string,
  after: string,
): { now: Record<string, string>; was: Record<string, string> } {
  if (oids === undefined || paths.some((p) => oids[p] === undefined))
    return { now: { range: after }, was: { range: before } };
  const now: Record<string, string> = {};
  const was: Record<string, string> = {};
  const sorted = [...paths].sort();
  for (const p of sorted.slice(0, FACET_PATHS)) {
    const o = oids[p];
    if (o === undefined) continue;
    now[`path:${p}`] = o[1];
    was[`path:${p}`] = o[0];
  }
  const rest = sorted.slice(FACET_PATHS);
  if (rest.length > 0) {
    now.rest = digest(rest.map((p) => `${p}\0${oids[p]?.[1] ?? ""}`));
    was.rest = digest(rest.map((p) => `${p}\0${oids[p]?.[0] ?? ""}`));
  }
  return { now, was };
}

/** A short digest of lines, for equality only: two FNV-1a 32-bit hashes, 16 hex digits. */
function digest(lines: readonly string[]): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (const ch of lines.join("\n")) {
    const c = ch.codePointAt(0) ?? 0;
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

/** A watch a push matched: who, which, and the changed paths its globs match. */
export type Match = { login: string; id: string; paths: string[] };

/**
 * The watches on `watchRef` that `paths` match, by login then id, after the `after` cursor
 * ("login\tid"). One lookup over the paths' index keys (≤ REPO_GLOBS rows), then globs in memory.
 */
export function matchesOf(
  sql: SqlStorage,
  watchRef: string,
  paths: readonly string[],
  after: string,
): Match[] {
  const keys = [...new Set(paths.flatMap(keysOf))];
  const rows = sql
    .exec<{ login: string; id: string; glob: string }>(
      "SELECT login, id, glob FROM watch_globs WHERE ref = ? AND prefix IN (SELECT value FROM json_each(?)) LIMIT ?",
      watchRef,
      JSON.stringify(keys),
      REPO_GLOBS,
    )
    .toArray();
  const by = new Map<string, Match>();
  for (const r of rows) {
    const k = `${r.login}\t${r.id}`;
    if (after !== "" && k <= after) continue;
    const hit = paths.filter((p) => matches(r.glob, p));
    if (hit.length === 0) continue;
    const m = by.get(k) ?? { login: r.login, id: r.id, paths: [] };
    m.paths = [...new Set([...m.paths, ...hit])].sort();
    by.set(k, m);
  }
  return [...by.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, m]) => m);
}

const branchName = (ref: string) => ref.replace(/^refs\/heads\//, "");

/** A notification's title for a watch: "AGENTS.md and 2 more changed on main". */
export function watchTitle(
  paths: readonly string[],
  total: number,
  ref: string,
): string {
  const [first] = paths;
  const more = total - 1;
  return `${first ?? "Watched files"}${more > 0 ? ` and ${more} more` : ""} changed on ${branchName(ref)}`;
}

/** Where a watch's notification points: the range compared, or the commit when the branch is new. */
export function watchUrl(repo: string, before: string, after: string): string {
  return before === ZERO_ID
    ? `/api/v3/repos/${repo}/commits/${after}`
    : `/api/v3/repos/${repo}/compare/${before}...${after}`;
}

/**
 * The alarm's watch step (local SQL; its events leave with the alarm's flush): one page of up to
 * STEP_ROWS pending pushes, each ≤ WATCH_PAGE matched watches in one `collab.watch` event.
 * Returns when to run again: soon while work is left, else null.
 */
export function step(
  sql: SqlStorage,
  emit: Emit,
  repo: string,
  head: string | null,
  now: number,
): number | undefined {
  let waiting = false;
  const rows = sql
    .exec<Pending>(
      "SELECT * FROM watch_pending ORDER BY seq LIMIT ?",
      STEP_ROWS,
    )
    .toArray();
  for (const w of rows) {
    const p = JSON.parse(w.actor) as Pusher;
    const quiet = reorders(sql, w, head, now);
    if (quiet === "wait") {
      waiting = true;
      continue;
    }
    const paths = (JSON.parse(w.paths) as string[]).filter(
      (x) => !quiet.has(x),
    );
    const oids =
      w.oids !== null
        ? (JSON.parse(w.oids) as Record<string, [string, string]>)
        : undefined;
    // Your own commits never ring you.
    const all = matchesOf(sql, w.watch_ref, paths, w.after).filter(
      (m) => m.login !== p.name.toLowerCase(),
    );
    const page = all.slice(0, WATCH_PAGE);
    const last = page.at(-1);
    if (all.length <= WATCH_PAGE || last === undefined)
      sql.exec("DELETE FROM watch_pending WHERE seq = ?", w.seq);
    else
      sql.exec(
        "UPDATE watch_pending SET after = ?, page = page + 1 WHERE seq = ?",
        `${last.login}\t${last.id}`,
        w.seq,
      );
    if (page.length === 0) continue;
    emit(
      p,
      "collab.watch",
      {
        ref: w.ref,
        before: w.before,
        after: w.oid,
        watches: page.length,
        page: w.page + 1,
        notify: {
          subject: {
            type: "Commit",
            title: watchTitle(paths, paths.length, w.ref),
            url: watchUrl(repo, w.before, w.oid),
          },
          participants: page.map((m) => ({
            login: m.login,
            reason: "watch" as const,
            subject: {
              type: "Commit" as const,
              title: watchTitle(m.paths, m.paths.length, w.ref),
              url: watchUrl(repo, w.before, w.oid),
            },
            state: watchFacets(m.paths, oids, w.before, w.oid),
            watch: {
              id: m.id,
              ref: w.ref,
              before: w.before,
              after: w.oid,
              paths: m.paths.slice(0, NAMED_PATHS),
              total: m.paths.length,
            },
          })),
        },
      },
      now,
    );
  }
  return waiting || due(sql) ? now + 1000 : undefined;
}

/**
 * The issue files among a pending push's paths whose change only reordered them (repo/record.ts
 * reorderedOnly), once the issue index has read the push: its tip for the ref is this push's
 * ref log entry's or a later one's. "wait" while it hasn't, up to QUIET_WAIT_MS; then none.
 */
function reorders(
  sql: SqlStorage,
  w: Pending,
  head: string | null,
  now: number,
): Set<string> | "wait" {
  const branch =
    w.ref === head
      ? null
      : w.ref.startsWith("refs/heads/")
        ? w.ref.slice("refs/heads/".length)
        : undefined;
  if (branch === undefined) return new Set();
  const paths = JSON.parse(w.paths) as string[];
  if (!hasIssueFiles(sql, branch, paths)) return new Set();
  const tip = issuesTip(sql, branch);
  const read =
    tip !== undefined &&
    sql
      .exec(
        "SELECT 1 FROM ref_log WHERE ref = ? AND seq >= ? AND new = ? LIMIT 1",
        w.ref,
        w.log_seq,
        tip,
      )
      .toArray().length > 0;
  if (read) return reorderedOnly(sql, branch, paths);
  return now - w.at < QUIET_WAIT_MS ? "wait" : new Set();
}

/**
 * Pull request `n` merged into `target`: the paths it changed (its head's overlap rows, ≤
 * PENDING_PATHS read) go to the watches on `target` as a push's would. Before forgetPull.
 */
export function pendMerge(
  sql: SqlStorage,
  p: Pusher,
  n: number,
  target: string,
  head: string | null,
  before: string,
  oid: string,
  now: number,
): void {
  const r = sql
    .exec<{ head_ref: string | null; head_repo: string | null }>(
      "SELECT head_ref, head_repo FROM reviews WHERE id = ?",
      n,
    )
    .toArray()[0];
  const own =
    r?.head_ref !== undefined && r.head_ref !== null && r.head_repo === null
      ? r.head_ref
      : `refs/pull/${n}/head`;
  const paths = sql
    .exec<{ path: string }>(
      "SELECT path FROM branch_paths WHERE ref = ? LIMIT ?",
      own,
      PENDING_PATHS,
    )
    .toArray()
    .map((x) => x.path);
  pend(sql, p, target, head, before, oid, paths, now, undefined);
}
