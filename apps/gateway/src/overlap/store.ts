// Overlap and watches (V3: program project/collab notebooks/overlap.md; docs/api/record.md "Overlaps").
//
// Two agents changing the same file learn of each other at push, before either opens a pull
// request; a change to AGENTS.md reaches every agent with open work in the repository.
//
// - The engine answers each pushed branch's changed paths inside the receive call the gateway
//   makes anyway (crates/engine/src/overlap.rs): capped, budgeted, trees only.
// - The push's ref update (Repo DO update / proposeMany) looks those paths up in branch_paths
//   (indexed point reads, no write, no subrequest) for the pusher's `remote:` lines, and leaves one
//   branch_paths_pending row per ref.
// - The alarm's index step (`step`) folds pending rows into branch_paths, emits collab.overlap
//   (deduplicated in overlap_seen) and pages collab.watched_path_changed (watch_pages). Local SQL;
//   the events leave through the outbox flush the alarm already does.
// - Rows go with their ref: a branch deleted, a pull request merged or closed (same transaction),
//   or no push for STALE_MS (the alarm's sweep).
//
// Notices are informational, never "conflict", and they never block. Agents get them as inbox
// deliveries (reason `subscribed`); people see them in the feed and on the pull request page.
import type { SqlStorage } from "@cloudflare/workers-types";
import { ZERO_ID } from "../wire";

/** Paths one ref keeps at most, over all its pushes (each push brings ≤ OVERLAP_PATHS). */
export const REF_PATHS = 1000;
/** The engine's per-tip cap (overlap.rs PATHS). */
export const OVERLAP_PATHS = 200;
/** Rows one push-time lookup reads at most. */
const LOOKUP_ROWS = 200;
/**
 * Index rows one push-time lookup scans at most, whoever they belong to. The other branches'
 * rows are picked from these, so a repository with many branches on the same paths (a mirror's,
 * all one identity's) costs a push this many reads, not paths × branches.
 */
export const LOOKUP_SCAN = 1000;
/**
 * Rows one index step reads, about: checked before each pending push and each announced ref, so
 * a step stops near it and the rest waits for the next alarm. Many branches on the same paths
 * make each push's announce read more, never the step.
 */
export const STEP_READS = 20_000;
/** `remote:` lines naming an overlap, at most (then one line with the rest and the link). */
export const REMOTE_LINES = 3;
/** Rows GET …/overlaps and the pull request page read at most. */
export const API_ROWS = 50;
/** Paths a collab.overlap event names at most. */
export const EVENT_PATHS = 20;
/**
 * Other refs one push's index step announces a new overlap with (one event each), at most. A step
 * folds STEP_ROWS pushes, so ≤ 1,250 local joins of ≤ OVERLAP_PATHS rows. Past it a branch isn't
 * told by event; the push's `remote:` count and GET …/overlaps still name every one.
 */
export const EVENT_REFS = 50;
/** Agents one collab.watched_path_changed event names: the notify consumer's per-event cap (events/notify.ts PER_EVENT). */
export const WATCH_PAGE = 50;
/** Pending rows one index step folds in (a push leaves ≤ 21). */
const STEP_ROWS = 25;
/** A branch with no push this long is stale, not active work: its rows go. */
export const STALE_MS = 30 * 86_400_000;
const STALE_PAGE = 2000;

/** Watched by default (V3 has no setting; one would be a Repo DO policy, platform's). */
export const WATCHED = [
  "AGENTS.md",
  "CLAUDE.md",
  ".github/AGENTS.md",
  "CODEOWNERS",
] as const;

/** The engine's answer for one ref (EngineReceive.paths). `paths` null: unknown. */
export interface PushPaths {
  paths: string[] | null;
  truncated?: boolean | undefined;
  reverted?: string[] | undefined;
  /** Each of `paths` then `reverted`: its blob before and after (the zero id: no file). */
  oids?: [string, string][] | undefined;
}

/** A push's changed paths' blobs, path → [before, after], when the engine said them for every path. */
export function oidsOf(
  p: PushPaths,
): Record<string, [string, string]> | undefined {
  const all = [...(p.paths ?? []), ...(p.reverted ?? [])];
  if (p.paths === null || p.oids === undefined || p.oids.length !== all.length)
    return undefined;
  const out: Record<string, [string, string]> = {};
  all.forEach((path, i) => {
    const o = p.oids?.[i];
    if (o !== undefined) out[path] = o;
  });
  return out;
}

/** Who pushed, as the index keeps it. */
export interface Pusher {
  name: string;
  kind: string;
  /** null: no account id. Rows queued before ids were nullable say 0; events read it through actorId. */
  id?: number | null | undefined;
  owner?: string | null | undefined;
}

/** One other ref's row for a path. */
export type Hit = {
  path: string;
  ref: string;
  agent: string;
  agent_kind: string;
  author: string;
  pr: number | null;
  last_push_at: number;
};

/** What a push prints: up to REMOTE_LINES hits, and how many files and other refs there are in all (of ≤ LOOKUP_ROWS rows). */
export interface PushOverlap {
  ref: string;
  shown: Hit[];
  files: number;
  refs: number;
}

/** refs/heads/<branch> (not the default branch, not the merge queue's groups) or refs/pull/<n>/head. */
export function indexed(ref: string, head: string | null): boolean {
  if (/^refs\/pull\/\d+\/head$/.test(ref)) return true;
  return (
    ref.startsWith("refs/heads/") &&
    ref !== head &&
    !ref.startsWith("refs/heads/gh-readonly-queue/")
  );
}

const pullOfRef = (ref: string): number | undefined => {
  const m = /^refs\/pull\/(\d+)\/head$/.exec(ref);
  return m !== null ? Number(m[1]) : undefined;
};

/** Ascending order of the first difference that isn't 0 (a sort's tie-breaks). */
const firstDiff = (...diffs: number[]): number =>
  diffs.find((d) => d !== 0) ?? 0;

/** A JSON column holding a list of strings (written by this file); [] if it isn't one. */
function strings(json: string): string[] {
  const v: unknown = JSON.parse(json);
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

/** A pull request's own ref: its branch in this repository, else refs/pull/<n>/head. */
const ownRefOf = (
  n: number,
  r: { head_ref: string | null; head_repo: string | null } | undefined,
): string =>
  r !== undefined && r.head_ref !== null && r.head_repo === null
    ? r.head_ref
    : `refs/pull/${n}/head`;

/** A ref's open pull request in this repository: refs/pull/<n>/head's own, or one from the branch. One indexed read. */
export function prOf(sql: SqlStorage, ref: string): number | undefined {
  const n = pullOfRef(ref);
  if (n !== undefined) return n;
  return sql
    .exec<{ id: number }>(
      "SELECT r.id FROM reviews r JOIN issues i ON i.number = r.id WHERE r.head_ref = ? AND r.head_repo IS NULL AND i.state = 'open' ORDER BY r.id DESC LIMIT 1",
      ref,
    )
    .toArray()[0]?.id;
}

const authorOf = (p: Pusher) =>
  p.kind === "agent" ? (p.owner ?? p.name) : p.name;

/** Distinct refs checked for a shared line of work per question (one indexed read each); past it, a ref counts as separate work. */
const LINE_REFS = 50;

/** The base refs of `ref`'s open pull requests in this repository (refs/pull/<n>/head's own, or the branch's). One indexed read. */
function basesOf(sql: SqlStorage, ref: string): string[] {
  const n = pullOfRef(ref);
  const rows =
    n !== undefined
      ? sql
          .exec<{ target: string }>(
            "SELECT r.target FROM reviews r JOIN issues i ON i.number = r.id WHERE r.id = ? AND i.state = 'open'",
            n,
          )
          .toArray()
      : sql
          .exec<{ target: string }>(
            "SELECT r.target FROM reviews r JOIN issues i ON i.number = r.id WHERE r.head_ref = ? AND r.head_repo IS NULL AND i.state = 'open' LIMIT 10",
            ref,
          )
          .toArray();
  return rows.map((r) => r.target);
}

/**
 * Whether two refs are one line of work rather than two: one is the base of the other's open
 * pull request. A branch cut from its base carries the base's changes (paths are measured against
 * the default branch), so their shared paths are the work building on itself, not a collision.
 * Cached per question; at most LINE_REFS other refs are looked up.
 */
function lineOf(sql: SqlStorage, ref: string): (other: string) => boolean {
  const mine = new Set(basesOf(sql, ref));
  const seen = new Map<string, boolean>();
  return (other) => {
    if (mine.has(other)) return true;
    let v = seen.get(other);
    if (v === undefined) {
      v = seen.size < LINE_REFS && basesOf(sql, other).includes(ref);
      seen.set(other, v);
    }
    return v;
  };
}

/**
 * At push, inside the ref update's transaction: the other refs that change any of `paths`. At
 * most LOOKUP_ROWS indexed reads, newest push first; undefined for none. The pusher's own other
 * branches are left out: they know their own work, and a mirror's sync identity pushes every
 * branch, so it would hear about all of them.
 */
export function lookup(
  sql: SqlStorage,
  ref: string,
  paths: readonly string[],
  pusher: string,
): PushOverlap | undefined {
  // Overlap informs a push and never fails one: it runs inside the ref update's transaction, so
  // any error here is logged and the push goes on without its `remote:` lines.
  try {
    return lookupIn(sql, ref, paths, pusher);
  } catch (error) {
    console.error("overlap lookup failed; the push goes on without it", error);
    return undefined;
  }
}

function lookupIn(
  sql: SqlStorage,
  ref: string,
  paths: readonly string[],
  pusher: string,
): PushOverlap | undefined {
  if (paths.length === 0) return undefined;
  const sameLine = lineOf(sql, ref);
  // The scan is capped before the filter, so the pusher's own rows can't make it read every
  // branch's (LOOKUP_SCAN): a mirror's sync identity owns them all.
  const rows = sql
    .exec<Hit>(
      `SELECT path, ref, agent, agent_kind, author, pr, last_push_at FROM branch_paths
       WHERE path IN (SELECT value FROM json_each(?)) LIMIT ?`,
      JSON.stringify(paths.slice(0, OVERLAP_PATHS)),
      LOOKUP_SCAN,
    )
    .toArray()
    .filter((r) => r.ref !== ref && r.agent !== pusher)
    .slice(0, LOOKUP_ROWS)
    .filter((r) => !sameLine(r.ref));
  if (rows.length === 0) return undefined;
  rows.sort((a, b) =>
    firstDiff(b.last_push_at - a.last_push_at, a.path.localeCompare(b.path)),
  );
  // One line per path, newest other push first.
  const shown: Hit[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (shown.length >= REMOTE_LINES) break;
    if (seen.has(r.path)) continue;
    seen.add(r.path);
    shown.push({ ...r, pr: r.pr ?? prOf(sql, r.ref) ?? null });
  }
  return {
    ref,
    shown,
    files: new Set(rows.map((r) => r.path)).size,
    refs: new Set(rows.map((r) => r.ref)).size,
  };
}

/** At push, inside the ref update's transaction: the paths for the index step. One row. */
export function record(
  sql: SqlStorage,
  p: Pusher,
  ref: string,
  before: string,
  oid: string,
  paths: PushPaths,
  isDefault: boolean,
  now: number,
): void {
  sql.exec(
    "INSERT INTO branch_paths_pending (ref, oid, before, paths, truncated, reverted, actor, default_branch, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ref,
    oid,
    before,
    paths.paths !== null
      ? JSON.stringify(paths.paths.slice(0, OVERLAP_PATHS))
      : null,
    paths.truncated === true ? 1 : 0,
    JSON.stringify((paths.reverted ?? []).slice(0, OVERLAP_PATHS)),
    JSON.stringify({
      name: p.name,
      kind: p.kind,
      id: p.id ?? null,
      owner: p.owner ?? null,
    }),
    isDefault ? 1 : 0,
    now,
  );
}

/** A ref's rows go (branch deleted; pull request merged or closed). Bounded by REF_PATHS. */
export function forgetRef(sql: SqlStorage, ref: string): void {
  sql.exec("DELETE FROM branch_paths WHERE ref = ?", ref);
  sql.exec("DELETE FROM branch_paths_pending WHERE ref = ?", ref);
  sql.exec("DELETE FROM overlap_seen WHERE a = ?", ref);
  sql.exec("DELETE FROM overlap_seen WHERE b = ?", ref);
}

/** Work for the index step is waiting (two reads of usually empty tables): the caller arms the alarm. */
export function due(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM branch_paths_pending LIMIT 1").toArray().length +
      sql.exec("SELECT 1 FROM watch_pages LIMIT 1").toArray().length >
    0
  );
}

/**
 * Pull request `n` merged into the default branch: the watched paths among its own indexed paths
 * changed there, so the watch goes out as for a push (≤ 4 point reads). Before forgetPull.
 */
export function watchMerge(
  sql: SqlStorage,
  p: Pusher,
  n: number,
  ref: string,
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
  const own = ownRefOf(n, r);
  const watched = sql
    .exec<{ path: string }>(
      "SELECT path FROM branch_paths WHERE ref = ? AND path IN (SELECT value FROM json_each(?))",
      own,
      JSON.stringify(WATCHED),
    )
    .toArray()
    .map((x) => x.path);
  if (watched.length > 0)
    sql.exec(
      "INSERT INTO watch_pages (ref, before, oid, paths, actor, at) VALUES (?, ?, ?, ?, ?, ?)",
      ref,
      before,
      oid,
      JSON.stringify(watched),
      JSON.stringify({
        name: p.name,
        kind: p.kind,
        id: p.id ?? null,
        owner: p.owner ?? null,
      }),
      now,
    );
}

/**
 * Pull request `n`'s paths as its code owners pass measured them, merge-base(base, head)..head
 * (pulls/consumer.ts; ≤ REF_PATHS, path order): they replace its head ref's rows, so a branch is
 * measured against the base its pull request states, not the default branch. Rows kept keep
 * their pusher; new ones take an existing row's, else the author's. ≤ 4 statements, each bounded
 * by REF_PATHS rows.
 */
export function measure(
  sql: SqlStorage,
  n: number,
  paths: readonly string[],
  now: number,
): void {
  const r = sql
    .exec<{
      head_ref: string | null;
      head_repo: string | null;
      author: string;
      author_kind: string;
    }>(
      "SELECT head_ref, head_repo, author, author_kind FROM reviews WHERE id = ?",
      n,
    )
    .toArray()[0];
  if (r === undefined) return;
  const own = ownRefOf(n, r);
  const list = JSON.stringify(paths.slice(0, REF_PATHS));
  const like = sql
    .exec<{
      agent: string;
      agent_kind: string;
      author: string;
      last_push_at: number;
    }>(
      "SELECT agent, agent_kind, author, last_push_at FROM branch_paths WHERE ref = ? LIMIT 1",
      own,
    )
    .toArray()[0] ?? {
    agent: r.author,
    agent_kind: r.author_kind,
    author: r.author,
    last_push_at: now,
  };
  sql.exec(
    "DELETE FROM branch_paths WHERE ref = ? AND path NOT IN (SELECT value FROM json_each(?))",
    own,
    list,
  );
  sql.exec(
    `INSERT INTO branch_paths (ref, path, author, agent, agent_kind, pr, last_push_at)
     SELECT ?, value, ?, ?, ?, ?, ? FROM json_each(?) WHERE value NOT IN (SELECT path FROM branch_paths WHERE ref = ?)`,
    own,
    like.author,
    like.agent,
    like.agent_kind,
    pullOfRef(own) ?? null,
    like.last_push_at,
    list,
    own,
  );
}

/**
 * The head `ref`'s open pull request was measured against its base at (measure, above), or undefined.
 * A push folded after that pass, for the same commit, adds nothing the pass left out (its paths
 * may be measured against the default branch). One or two indexed reads.
 */
function measuredAt(sql: SqlStorage, ref: string): string | undefined {
  const n = prOf(sql, ref);
  if (n === undefined) return undefined;
  return (
    sql
      .exec<{ m: string | null }>(
        "SELECT json_extract(checked, '$.measured') AS m FROM reviews WHERE id = ?",
        n,
      )
      .toArray()[0]?.m ?? undefined
  );
}

/** Pull request `n` was merged or closed: its own rows, and its branch's (a branch in this repository). */
export function forgetPull(sql: SqlStorage, n: number): void {
  forgetRef(sql, `refs/pull/${n}/head`);
  const r = sql
    .exec<{ head_ref: string | null; head_repo: string | null }>(
      "SELECT head_ref, head_repo FROM reviews WHERE id = ?",
      n,
    )
    .toArray()[0];
  if (r !== undefined && r.head_ref !== null && r.head_repo === null)
    forgetRef(sql, r.head_ref);
}

/** Overlaps for the pull request page: ≤ API_ROWS rows, each with its pull request. */
export function overlaps(
  sql: SqlStorage,
  q: { ref?: string; path?: string },
  limit = API_ROWS,
): Hit[] {
  return overlapPage(sql, q, limit).hits;
}

/**
 * GET …/overlaps: ≤ `limit` (≤ API_ROWS) rows, each with its pull request, and whether more share
 * the paths than were read (`more`), so the answer can say it was cut.
 */
export function overlapPage(
  sql: SqlStorage,
  q: { ref?: string; path?: string },
  limit = API_ROWS,
): { hits: Hit[]; more: boolean } {
  const n = Math.max(1, Math.min(limit, API_ROWS));
  // One row past the limit says whether there are more; it's dropped below.
  // No ORDER BY in SQL: the LIMIT then stops the join early (≤ REF_PATHS rows of `ref` walked).
  const rows =
    q.ref !== undefined
      ? sql
          .exec<Hit>(
            `SELECT b.path, b.ref, b.agent, b.agent_kind, b.author, b.pr, b.last_push_at
           FROM branch_paths a JOIN branch_paths b ON b.path = a.path AND b.ref != a.ref
           WHERE a.ref = ?${q.path !== undefined ? " AND a.path = ?" : ""} LIMIT ?`,
            ...(q.path !== undefined ? [q.ref, q.path] : [q.ref]),
            n + 1,
          )
          .toArray()
      : q.path !== undefined
        ? sql
            .exec<Hit>(
              "SELECT path, ref, agent, agent_kind, author, pr, last_push_at FROM branch_paths WHERE path = ? LIMIT ?",
              q.path,
              n + 1,
            )
            .toArray()
        : [];
  const more = rows.length > n;
  rows.splice(n);
  if (q.ref !== undefined) {
    const sameLine = lineOf(sql, q.ref);
    rows.splice(0, rows.length, ...rows.filter((r) => !sameLine(r.ref)));
  }
  const prs = new Map<string, number | undefined>();
  for (const r of rows)
    if (r.pr === null && !prs.has(r.ref)) prs.set(r.ref, prOf(sql, r.ref));
  const hits = rows
    .map((r) => ({ ...r, pr: r.pr ?? prs.get(r.ref) ?? null }))
    .sort((a, b) =>
      firstDiff(
        b.last_push_at - a.last_push_at,
        a.ref.localeCompare(b.ref),
        a.path.localeCompare(b.path),
      ),
    );
  return { hits, more };
}

/** The pull request page's "Also changing these files": other refs on its paths, grouped (≤ API_ROWS rows read). */
export function pullOverlaps(
  sql: SqlStorage,
  n: number,
): {
  ref: string;
  pr: number | null;
  agent: string;
  agent_kind: string;
  author: string;
  last_push_at: number;
  paths: string[];
}[] {
  const r = sql
    .exec<{ head_ref: string | null; head_repo: string | null }>(
      "SELECT head_ref, head_repo FROM reviews WHERE id = ?",
      n,
    )
    .toArray()[0];
  if (r === undefined) return [];
  const ref = ownRefOf(n, r);
  const groups = new Map<
    string,
    {
      ref: string;
      pr: number | null;
      agent: string;
      agent_kind: string;
      author: string;
      last_push_at: number;
      paths: string[];
    }
  >();
  for (const h of overlaps(sql, { ref })) {
    if (h.pr === n) continue;
    const g = groups.get(h.ref) ?? {
      ref: h.ref,
      pr: h.pr,
      agent: h.agent,
      agent_kind: h.agent_kind,
      author: h.author,
      last_push_at: h.last_push_at,
      paths: [],
    };
    g.paths.push(h.path);
    groups.set(h.ref, g);
  }
  return [...groups.values()].map((g) => ({ ...g, paths: g.paths.sort() }));
}

/** What the index step emits through the Repo DO (its emit: the actor, the type, the payload with `notify`). */
export type Emit = (
  a: Pusher,
  type: string,
  payload: Record<string, unknown>,
  at: number,
) => void;

type Pending = {
  seq: number;
  ref: string;
  oid: string;
  before: string;
  paths: string | null;
  truncated: number;
  reverted: string;
  actor: string;
  default_branch: number;
  at: number;
};

/** What an index step may still read (STEP_READS), less what its queries have read so far. */
interface StepReads {
  left: number;
}

/** A query's rows, charged to the step by what SQLite read for them (the cursor's rowsRead). */
function charged<T>(
  reads: StepReads,
  cursor: { toArray(): T[]; readonly rowsRead: number },
): T[] {
  const rows = cursor.toArray();
  reads.left -= cursor.rowsRead;
  return rows;
}

/**
 * The alarm's index step (local SQL; its events leave with the alarm's flush): fold up to
 * STEP_ROWS pending pushes into branch_paths with their collab.overlap events, stopping near
 * STEP_READS rows read, then one page of each watch in flight (≤ 2). Returns when to run again:
 * soon while work is left, else null.
 */
export function step(
  sql: SqlStorage,
  emit: Emit,
  repo: string,
  now: number,
): number | undefined {
  const reads: StepReads = { left: STEP_READS };
  const rows = sql
    .exec<Pending>(
      "SELECT * FROM branch_paths_pending ORDER BY seq LIMIT ?",
      STEP_ROWS,
    )
    .toArray();
  for (const row of rows) {
    // The rest wait for the next alarm: a step's reads stay near STEP_READS however many
    // branches share the pushed paths.
    if (reads.left <= 0) break;
    sql.exec("DELETE FROM branch_paths_pending WHERE seq = ?", row.seq);
    const p = JSON.parse(row.actor) as Pusher;
    let paths = row.paths !== null ? strings(row.paths) : undefined;
    if (row.default_branch !== 0) {
      const watched = (paths ?? []).filter((x) =>
        (WATCHED as readonly string[]).includes(x),
      );
      if (watched.length > 0)
        sql.exec(
          "INSERT INTO watch_pages (ref, before, oid, paths, actor, at) VALUES (?, ?, ?, ?, ?, ?)",
          row.ref,
          row.before,
          row.oid,
          JSON.stringify(watched),
          row.actor,
          row.at,
        );
      continue;
    }
    if (!live(sql, row.ref)) continue;
    if (
      paths !== undefined &&
      paths.length > 0 &&
      measuredAt(sql, row.ref) === row.oid
    ) {
      // Its pull request's pass already measured this commit against its base: keep to those paths.
      const kept = new Set(
        charged(
          reads,
          sql.exec<{ path: string }>(
            "SELECT path FROM branch_paths WHERE ref = ? AND path IN (SELECT value FROM json_each(?))",
            row.ref,
            JSON.stringify(paths),
          ),
        ).map((x) => x.path),
      );
      paths = paths.filter((x) => kept.has(x));
    }
    fold(sql, row.ref, p, paths, strings(row.reverted), row.at, reads);
    if (paths !== undefined && paths.length > 0)
      announce(sql, emit, repo, row.ref, p, paths, now, reads);
  }
  for (const w of sql
    .exec<WatchRow>("SELECT * FROM watch_pages ORDER BY id LIMIT 2")
    .toArray())
    watchPage(sql, emit, repo, w, now);
  const more =
    sql.exec("SELECT 1 FROM branch_paths_pending LIMIT 1").toArray().length +
    sql.exec("SELECT 1 FROM watch_pages LIMIT 1").toArray().length;
  return more > 0 ? now + 1000 : undefined;
}

/** Still active work: the branch exists, or the pull request is open. */
function live(sql: SqlStorage, ref: string): boolean {
  const n = pullOfRef(ref);
  if (n !== undefined)
    return (
      sql
        .exec("SELECT 1 FROM issues WHERE number = ? AND state = 'open'", n)
        .toArray().length > 0
    );
  return (
    sql.exec("SELECT 1 FROM refs WHERE name = ?", ref).toArray().length > 0
  );
}

/** One push into branch_paths: every row of the ref is as fresh as its last push; reverted paths go; new ones up to REF_PATHS. */
function fold(
  sql: SqlStorage,
  ref: string,
  p: Pusher,
  paths: string[] | undefined,
  reverted: string[],
  at: number,
  reads: StepReads,
): void {
  sql.exec("UPDATE branch_paths SET last_push_at = ? WHERE ref = ?", at, ref);
  if (reverted.length > 0)
    sql.exec(
      "DELETE FROM branch_paths WHERE ref = ? AND path IN (SELECT value FROM json_each(?))",
      ref,
      JSON.stringify(reverted),
    );
  if (paths === undefined || paths.length === 0) return;
  const have =
    charged(
      reads,
      sql.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM branch_paths WHERE ref = ?",
        ref,
      ),
    )[0]?.n ?? 0;
  const known = new Set(
    charged(
      reads,
      sql.exec<{ path: string }>(
        "SELECT path FROM branch_paths WHERE ref = ? AND path IN (SELECT value FROM json_each(?))",
        ref,
        JSON.stringify(paths),
      ),
    ).map((r) => r.path),
  );
  let room = REF_PATHS - have;
  const pr = pullOfRef(ref);
  for (const path of paths) {
    if (known.has(path)) {
      sql.exec(
        "UPDATE branch_paths SET agent = ?, agent_kind = ?, author = ? WHERE ref = ? AND path = ?",
        p.name,
        p.kind,
        authorOf(p),
        ref,
        path,
      );
    } else if (room > 0) {
      room--;
      sql.exec(
        "INSERT INTO branch_paths (ref, path, author, agent, agent_kind, pr, last_push_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ref,
        path,
        authorOf(p),
        p.name,
        p.kind,
        pr,
        at,
      );
    }
  }
}

const branchName = (ref: string) => ref.replace(/^refs\/heads\//, "");

/** collab.overlap for each other ref (≤ EVENT_REFS) that now shares a path it didn't when the last one went. */
function announce(
  sql: SqlStorage,
  emit: Emit,
  repo: string,
  ref: string,
  p: Pusher,
  paths: string[],
  now: number,
  reads: StepReads,
): void {
  const sameLine = lineOf(sql, ref);
  // Capped before the filter, as lookup's scan is (LOOKUP_SCAN).
  const others = [
    ...new Set(
      charged(
        reads,
        sql.exec<{ ref: string }>(
          "SELECT ref FROM branch_paths WHERE path IN (SELECT value FROM json_each(?)) LIMIT ?",
          JSON.stringify(paths),
          LOOKUP_SCAN,
        ),
      )
        .map((r) => r.ref)
        .filter((o) => o !== ref),
    ),
  ]
    .filter((o) => !sameLine(o))
    .slice(0, EVENT_REFS);
  for (const other of others) {
    // Past the step's reads, the other refs aren't told by event; GET …/overlaps still names them.
    if (reads.left <= 0) break;
    const shared = charged(
      reads,
      sql.exec<{
        path: string;
        agent: string;
        agent_kind: string;
        author: string;
      }>(
        `SELECT b.path, b.agent, b.agent_kind, b.author FROM branch_paths a JOIN branch_paths b ON b.ref = ? AND b.path = a.path
         WHERE a.ref = ? ORDER BY a.path LIMIT ?`,
        other,
        ref,
        OVERLAP_PATHS,
      ),
    );
    const [first] = shared;
    if (first === undefined) continue;
    // One agent's (or person's) own branches overlapping: nobody else to tell. The pusher saw the
    // `remote:` line; an event would only be noise in their own inbox.
    if (shared.every((s) => s.agent === p.name)) continue;
    const [a, b] = ref < other ? [ref, other] : [other, ref];
    const before = new Set(
      strings(
        sql
          .exec<{ paths: string }>(
            "SELECT paths FROM overlap_seen WHERE a = ? AND b = ?",
            a,
            b,
          )
          .toArray()[0]?.paths ?? "[]",
      ),
    );
    if (shared.every((s) => before.has(s.path))) continue;
    sql.exec(
      "INSERT INTO overlap_seen (a, b, paths, at) VALUES (?, ?, ?, ?) ON CONFLICT (a, b) DO UPDATE SET paths = excluded.paths, at = excluded.at",
      a,
      b,
      JSON.stringify(shared.map((s) => s.path)),
      now,
    );
    const pr = prOf(sql, ref);
    const otherPr = prOf(sql, other);
    const lead = `${first.path}${shared.length > 1 ? ` and ${shared.length - 1} more` : ""}`;
    const body = {
      paths: shared.slice(0, EVENT_PATHS).map((s) => s.path),
      paths_total: shared.length,
    };
    const pusher = {
      agent: p.name,
      agent_kind: p.kind,
      author: p.owner ?? p.name,
    };
    // One event (one fact, one feed row), told to each side in its own words and thread (its own
    // ref's overlaps): the pusher about the other branch, the other branch's agents about the push.
    // Agents only: people see it in the feed and on the pull request page.
    const mine = {
      type: "Commit" as const,
      title: `${lead} also changed by ${whoOf(first)} on ${whereOf(other, otherPr)}`,
      url: overlapsUrl(repo, ref),
    };
    const theirs = {
      type: "Commit" as const,
      title: `${lead} also changed by ${whoOf(pusher)} on ${whereOf(ref, pr)}`,
      url: overlapsUrl(repo, other),
    };
    const agents = [
      ...new Set(
        shared
          .filter((s) => s.agent_kind === "agent" && s.agent !== p.name)
          .map((s) => s.agent),
      ),
    ]; // every one: ≤ OVERLAP_PATHS rows, and the notify consumer pages them (PER_EVENT)
    const participants = [
      ...(p.kind === "agent"
        ? [{ login: p.name, reason: "subscribed" as const, self: true }]
        : []),
      ...agents.map((login) => ({
        login,
        reason: "subscribed" as const,
        subject: theirs,
      })),
    ];
    emit(
      p,
      "collab.overlap",
      {
        ref,
        other_ref: other,
        ...body,
        pr: pr ?? null,
        other_pr: otherPr ?? null,
        other: {
          agent: first.agent,
          agent_kind: first.agent_kind,
          author: first.author,
        },
        ...(participants.length > 0
          ? { notify: { subject: mine, participants } }
          : {}),
      },
      now,
    );
  }
}

/** A ref as a person types it: a branch's name, else the whole ref (refs/pull/<n>/head). */
export const shortRef = (ref: string) =>
  ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
/** A query value with its slashes kept: ?ref=agents/intern-bot/tiles. */
const q = (v: string) => encodeURIComponent(v).replace(/%2F/g, "/");
/** The API's overlaps for a ref (a notification's subject): the agents' way in. */
const overlapsUrl = (repo: string, ref: string) =>
  `/api/v3/repos/${repo}/overlaps?ref=${q(shortRef(ref))}`;
/** "builder-7 for ines", or a person's (or an ownerless agent's) bare name. */
const whoOf = (h: {
  agent: string;
  agent_kind: string;
  author: string | null;
}) =>
  h.agent_kind === "agent" && h.author !== null && h.author !== h.agent
    ? `${h.agent} for ${h.author}`
    : h.agent;
/** "fix/diacritics (pull request #11)", "pull request #12", or a branch alone. */
const whereOf = (ref: string, pr: number | undefined) => {
  const n = pullOfRef(ref);
  return n !== undefined
    ? `pull request #${n}`
    : `${branchName(ref)}${pr !== undefined ? ` (pull request #${pr})` : ""}`;
};

type WatchRow = {
  id: number;
  ref: string;
  before: string;
  oid: string;
  paths: string;
  actor: string;
  after: string;
  page: number;
  at: number;
};

/** One page of a watch: the next WATCH_PAGE agents with active work (by login, one indexed seek each), in one event. */
function watchPage(
  sql: SqlStorage,
  emit: Emit,
  repo: string,
  w: WatchRow,
  now: number,
): void {
  const agents: string[] = [];
  let after = w.after;
  while (agents.length < WATCH_PAGE) {
    const next = sql
      .exec<{ agent: string }>(
        "SELECT agent FROM branch_paths WHERE agent_kind = 'agent' AND agent > ? ORDER BY agent LIMIT 1",
        after,
      )
      .toArray()[0];
    if (next === undefined) break;
    agents.push(next.agent);
    after = next.agent;
  }
  const done = agents.length < WATCH_PAGE;
  if (done) sql.exec("DELETE FROM watch_pages WHERE id = ?", w.id);
  else
    sql.exec(
      "UPDATE watch_pages SET after = ?, page = page + 1 WHERE id = ?",
      after,
      w.id,
    );
  // The pusher's own other work needs no notice of its own change (notify leaves the actor out).
  const p = JSON.parse(w.actor) as Pusher;
  const paths = strings(w.paths);
  if (agents.length === 0 && w.page > 0) return;
  emit(
    p,
    "collab.watched_path_changed",
    {
      ref: w.ref,
      before: w.before,
      after: w.oid,
      paths,
      page: w.page + 1,
      last_page: done,
      ...(agents.length > 0
        ? {
            notify: {
              subject: {
                type: "Commit",
                title: `${paths.join(", ")} changed on ${branchName(w.ref)} (${w.oid.slice(0, 7)})`,
                url: `/api/v3/repos/${repo}/commits/${w.oid}`,
              },
              participants: agents.map((login) => ({
                login,
                reason: "subscribed" as const,
              })),
            },
          }
        : {}),
    },
    now,
  );
}

/** The alarm's sweep: rows of refs with no push for STALE_MS, a page at a time. Returns when to come back. */
export function sweepStale(sql: SqlStorage, now: number): number | undefined {
  const cutoff = now - STALE_MS;
  const gone = sql
    .exec<{ ref: string }>(
      "SELECT DISTINCT ref FROM (SELECT ref FROM branch_paths WHERE last_push_at < ? LIMIT ?)",
      cutoff,
      STALE_PAGE,
    )
    .toArray();
  for (const g of gone) forgetRef(sql, g.ref);
  const oldest = sql
    .exec<{ t: number | null }>(
      "SELECT MIN(last_push_at) AS t FROM branch_paths",
    )
    .one().t;
  if (oldest === null) return undefined;
  return oldest < cutoff ? now + 1000 : oldest + STALE_MS;
}

/** "2 h ago": the age of a push, in the remote line's words. */
export function ago(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  const d = Math.floor(s / 86_400);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

/** One overlap in a `remote:` line's words: "src/geocode.ts is also changed by builder-7 for ines on fix/diacritics, pushed just now". */
export function workOf(
  h: Pick<
    Hit,
    "path" | "ref" | "agent" | "agent_kind" | "author" | "last_push_at"
  >,
  now: number,
): string {
  const n = pullOfRef(h.ref);
  return `${h.path} is also changed by ${whoOf(h)} on ${n !== undefined ? `pull request #${n}` : branchName(h.ref)}, pushed ${ago(h.last_push_at, now)}`;
}

/**
 * The `remote:` lines for one pushed ref: up to REMOTE_LINES overlaps, newest other push first,
 * then a line with the rest and a link a person can open from the terminal: the newest other
 * work's pull request (its files), else that branch compared with the default branch (`base`).
 * `site` is the repository's page (https://host/owner/repo). Informational: never "conflict".
 */
export function remoteLines(
  o: PushOverlap,
  site: string,
  base: string | undefined,
  now: number,
): string[] {
  const lines = o.shown.map((h) => workOf(h, now));
  const files = o.files - new Set(o.shown.map((h) => h.path)).size;
  const top = o.shown[0];
  const pr =
    top !== undefined ? (pullOfRef(top.ref) ?? top.pr ?? undefined) : undefined;
  const branch = top !== undefined ? branchName(top.ref) : "";
  const [what, url] =
    pr !== undefined
      ? [`pull request #${pr}`, `${site}/pull/${pr}/files`]
      : [
          base !== undefined ? `${branch} compared with ${base}` : branch,
          `${site}/compare?${base !== undefined ? `base=${q(base)}&` : ""}head=${q(branch)}`,
        ];
  const more =
    files > 0 ? `…and ${files} more ${files === 1 ? "file" : "files"}. ` : "";
  lines.push(
    o.refs > 1
      ? `${more}${o.refs} other branches change them; the newest is ${what}: ${url}`
      : `${more}See ${what}: ${url}`,
  );
  return lines;
}

/** Whether `ref`'s push is one the index takes (and with `head`, the default branch's for watches). */
export function wantsPaths(
  ref: string,
  head: string | null,
  oid: string,
): "index" | "watch" | undefined {
  if (oid === ZERO_ID) return undefined;
  if (ref === head) return "watch";
  return indexed(ref, head) ? "index" : undefined;
}
