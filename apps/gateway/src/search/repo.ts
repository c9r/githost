// Search inside one Repo DO (docs/SEARCH.md; migrations/search/0001-repo.sql): issue and pull
// request text over external-content FTS5, commits over a contentless FTS5 with a small row
// each, and the code index's manifest. A query is one Repo DO call per repository, and the
// access check runs in that call (Repo.search), so a search costs the caller's verify, ≤5 Repo
// DO calls and at most one engine call.
import type { SqlStorage } from "@cloudflare/workers-types";
import { ownValue } from "../own";
import type { RateState } from "../accounts/ratelimit";
import type { EngineCommit } from "./meta";
import type { MetaQuery, Range } from "./metaquery";

/** A Repo DO asks the search queue to build an index at most this often (a push asks too). */
export const SEARCH_ASK_MS = 10 * 60 * 1000;

/** What a search asks one Repo DO (Repo.search). */
export type RepoSearchReq =
  | {
      kind: "issues";
      q: MetaQuery;
      page: Page;
      issues: boolean;
      pulls: boolean;
    }
  | { kind: "commits"; q: MetaQuery; page: Page }
  /** The code index's manifest, for a query (asks for the index when it's behind) or the status endpoint. */
  | { kind: "code" | "index" };

type Rate = RateState | undefined;
export type RepoSearchRes =
  | { ok: false; anonymous: boolean; rate?: Rate }
  | {
      ok: true;
      repo: string;
      /** An index this answer read is still being built. */
      incomplete: boolean;
      rate?: Rate;
      total?: number;
      issues?: IssueRow[];
      commits?: CommitHit[];
      /** For the engine: the repository's storage key and packs (commits' display data, code). */
      key?: string | null;
      packs?: string[];
      manifest?: Manifest | undefined;
      /** Nothing pushed yet. */
      empty?: boolean;
      fork?: boolean;
    };

/** A watermark meaning "every row": the trigger indexes all of them, the backfill is done. */
export const ALL = Number.MAX_SAFE_INTEGER;
/** Rows of each table one backfill pass indexes. */
export const FTS_PAGE = 2000;

const through = (
  sql: SqlStorage,
  k: "fts_issues_through" | "fts_comments_through",
): number =>
  Number(
    sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]
      ?.v ?? ALL,
  );

/** Whether the issue and comment indexes hold every row (no backfill left). */
export function ftsReady(sql: SqlStorage): boolean {
  return (
    through(sql, "fts_issues_through") === ALL &&
    through(sql, "fts_comments_through") === ALL
  );
}

/**
 * One backfill page of each index (rows from before the search migration), in key order, raising
 * the watermark past it; at the end of a table its watermark becomes ALL. The caller runs it in a
 * transaction. True when both are done.
 */
export function ftsBackfill(sql: SqlStorage): boolean {
  const page = (
    k: "fts_issues_through" | "fts_comments_through",
    table: string,
    key: string,
    fts: string,
    cols: string,
  ) => {
    const from = through(sql, k);
    if (from === ALL) return;
    const last = sql
      .exec<{ n: number; top: number | null }>(
        `SELECT count(*) AS n, max(${key}) AS top FROM (SELECT ${key} FROM ${table} WHERE ${key} > ? ORDER BY ${key} LIMIT ?)`,
        from,
        FTS_PAGE,
      )
      .one();
    sql.exec(
      `INSERT INTO ${fts} (rowid, ${cols}) SELECT ${key}, ${cols} FROM ${table} WHERE ${key} > ? AND ${key} <= ?`,
      from,
      last.top ?? from,
    );
    sql.exec(
      "UPDATE meta SET v = ? WHERE k = ?",
      String(last.n < FTS_PAGE ? ALL : (last.top as number)),
      k,
    );
  };
  page("fts_issues_through", "issues", "number", "issues_fts", "title, body");
  page("fts_comments_through", "comments", "id", "comments_fts", "body");
  return ftsReady(sql);
}

/** After a restore replaced every row (repo/export.ts): rebuild both indexes from their tables. */
export function ftsRebuild(sql: SqlStorage): void {
  if (
    sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'issues_fts'").toArray()
      .length === 0
  )
    return;
  sql.exec("INSERT INTO issues_fts (issues_fts) VALUES ('rebuild')");
  sql.exec("INSERT INTO comments_fts (comments_fts) VALUES ('rebuild')");
  sql.exec(
    "INSERT OR REPLACE INTO meta (k, v) VALUES ('fts_issues_through', ?), ('fts_comments_through', ?)",
    String(ALL),
    String(ALL),
  );
}

// ---- issues and pull requests ----

export interface IssueRow {
  number: number;
  pull: number;
  title: string;
  body: string;
  author: string;
  /** The author's kind, and id and a Bot author's owner as kept at write (collab/2; null on older rows). */
  author_kind: string | null;
  author_id: number | null;
  author_owner: string | null;
  /** That owner's type (collab/3); null on older rows. */
  author_owner_type?: "User" | "Bot" | "Organization" | null;
  state: "open" | "closed";
  state_reason: string | null;
  merged: number;
  draft: number;
  labels: { name: string; color: string }[];
  assignees: string[];
  comments: number;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  merged_at: number | null;
  score: number;
}

export interface Page {
  /** Rows to skip and to return, after sorting. A multi-repository search asks each for offset+limit from 0. */
  offset: number;
  limit: number;
  sort: string | undefined;
  order: "asc" | "desc";
}

/** The match expression for a column set: every word, as a quoted prefix (user input can't inject FTS syntax). */
const quote = (w: string) => `"${w.replace(/"/g, '""')}"*`;
function matchOf(
  words: string[],
  cols: string[] | undefined,
  here: string[],
): string | undefined {
  if (words.length === 0) return undefined;
  const use = cols !== undefined ? here.filter((c) => cols.includes(c)) : here;
  if (use.length === 0) return undefined;
  const scope = use.length < here.length ? `{${use.join(" ")}} : ` : "";
  return words.map((w) => `${scope}${quote(w)}`).join(" AND ");
}

// The expressions an issue row is filtered and sorted by (i: issues, r: its pull part).
const STATE =
  "(CASE WHEN i.state = 'open' AND coalesce(r.state, 'open') NOT IN ('merged', 'closed') THEN 'open' ELSE 'closed' END)";
const MERGED = "(coalesce(r.state, '') = 'merged')";
const UPDATED = "max(i.updated_at, coalesce(r.updated_at, 0))";
const COMMENTS =
  "(SELECT count(*) FROM comments c WHERE c.review = i.number AND c.path IS NULL)";
/** An issue row's columns (FROM issues i LEFT JOIN reviews r). */
const ROW_COLS = `i.number, i.pull, i.title, i.body, i.author, i.author_kind, coalesce(i.author_id, r.author_id) AS author_id, coalesce(i.author_owner, r.author_owner) AS author_owner, (CASE WHEN i.author_owner IS NOT NULL THEN i.author_owner_type ELSE r.author_owner_type END) AS author_owner_type, ${STATE} AS state, i.state_reason, ${MERGED} AS merged, coalesce(r.draft, 0) AS draft,
  ${COMMENTS} AS comments, i.created_at, ${UPDATED} AS updated_at, i.closed_at, (CASE WHEN ${MERGED} THEN i.closed_at END) AS merged_at`;
const COLS: Record<string, string> = {
  created_at: "i.created_at",
  updated_at: UPDATED,
  closed_at: "i.closed_at",
  merged_at: `(CASE WHEN ${MERGED} THEN i.closed_at END)`,
  comments: COMMENTS,
};

/** One person qualifier as SQL: author:, assignee:, commenter:, mentions:, review-requested:, or involves: (any). */
function personSql(
  role: string | undefined,
  login: string,
  args: unknown[],
): string {
  const parts: string[] = [];
  const want = (r: string) => role === undefined || role === r;
  if (want("author")) {
    parts.push("lower(i.author) = ?");
    args.push(login);
  }
  if (want("assignee")) {
    parts.push(
      "EXISTS (SELECT 1 FROM issue_assignees a WHERE a.issue = i.number AND lower(a.login) = ?)",
    );
    args.push(login);
  }
  if (want("commenter")) {
    parts.push(
      "EXISTS (SELECT 1 FROM comments c WHERE c.review = i.number AND lower(c.author) = ?)",
    );
    args.push(login);
  }
  if (want("review_requested")) {
    parts.push(
      "EXISTS (SELECT 1 FROM pull_reviewers p WHERE p.pull = i.number AND lower(p.login) = ?)",
    );
    args.push(login);
  }
  if (want("mention")) {
    // `@login` in the title, body or a comment: a substring test, scoped to this repository's rows.
    const at = `@${login}`;
    parts.push(
      "(instr(lower(i.title || ' ' || i.body), ?) > 0 OR EXISTS (SELECT 1 FROM comments c WHERE c.review = i.number AND instr(lower(c.body), ?) > 0))",
    );
    args.push(at, at);
  }
  const [only] = parts;
  return parts.length === 1 && only !== undefined
    ? only
    : `(${parts.join(" OR ")})`;
}

function rangeSql(expr: string, r: Range, w: string[], args: unknown[]): void {
  if (r.lo !== undefined) {
    w.push(`${expr} >= ?`);
    args.push(r.lo);
  }
  if (r.hi !== undefined) {
    w.push(`${expr} < ?`);
    args.push(r.hi);
  }
}

/**
 * A page of this repository's issues and pull requests matching `q`, and how many match.
 * `kinds` is what the caller may read here (issues, pull requests, or both), decided by can().
 */
export function searchIssues(
  sql: SqlStorage,
  q: MetaQuery,
  kinds: { issues: boolean; pulls: boolean },
  p: Page,
): { total: number; rows: IssueRow[] } {
  if (!kinds.issues && !kinds.pulls) return { total: 0, rows: [] };
  const w: string[] = [];
  const args: unknown[] = [];
  if (!kinds.issues) w.push("i.pull = 1");
  if (!kinds.pulls) w.push("i.pull = 0");
  let join = "";
  const joinArgs: unknown[] = [];
  const words = q.words;
  const inMain = matchOf(words, q.cols, ["title", "body"]);
  const inComments =
    words.length > 0 && (q.cols === undefined || q.cols.includes("comments"))
      ? words.map(quote).join(" AND ")
      : undefined;
  if (words.length > 0) {
    // Every word in the title and body, or every word in one comment. Ranked by the title and body.
    const any: string[] = [];
    if (inMain !== undefined) {
      join =
        "LEFT JOIN (SELECT rowid AS n, rank AS rank FROM issues_fts WHERE issues_fts MATCH ?) f ON f.n = i.number";
      joinArgs.push(inMain);
      any.push("f.n IS NOT NULL");
    }
    if (inComments !== undefined) {
      any.push(
        "i.number IN (SELECT c.review FROM comments c WHERE c.id IN (SELECT rowid FROM comments_fts WHERE comments_fts MATCH ?))",
      );
      args.push(inComments);
    }
    w.push(any.length > 0 ? `(${any.join(" OR ")})` : "0");
  }
  for (const person of q.people)
    w.push(personSql(person.roles?.[0], person.login, args));
  for (const l of q.labels) {
    w.push(
      "EXISTS (SELECT 1 FROM issue_labels il JOIN labels l ON l.id = il.label WHERE il.issue = i.number AND l.name = ? COLLATE NOCASE)",
    );
    args.push(l);
  }
  const IS: Record<string, string> = {
    issue: "i.pull = 0",
    pr: "i.pull = 1",
    open: `${STATE} = 'open'`,
    closed: `${STATE} = 'closed'`,
    merged: MERGED,
    unmerged: `(i.pull = 1 AND NOT ${MERGED} AND ${STATE} = 'closed')`,
    draft: "coalesce(r.draft, 0) = 1",
  };
  for (const v of q.is) {
    const cond = IS[v];
    // parseMeta lets through only the is:, state: and type: values IS has.
    if (cond === undefined) throw new Error(`no condition for is:${v}`);
    w.push(cond);
  }
  for (const v of q.no)
    w.push(
      v === "label"
        ? "NOT EXISTS (SELECT 1 FROM issue_labels il WHERE il.issue = i.number)"
        : "NOT EXISTS (SELECT 1 FROM issue_assignees a WHERE a.issue = i.number)",
    );
  if (q.draft !== undefined)
    w.push(
      q.draft
        ? "coalesce(r.draft, 0) = 1"
        : "(i.pull = 1 AND coalesce(r.draft, 0) = 0)",
    );
  for (const [col, r] of Object.entries(q.nums))
    rangeSql(COLS[col] ?? "NULL", r, w, args);
  for (const [col, r] of Object.entries(q.ranges))
    rangeSql(COLS[col] ?? "NULL", r, w, args);
  const from = `FROM issues i LEFT JOIN reviews r ON r.id = i.number AND i.pull = 1 ${join} ${w.length > 0 ? `WHERE ${w.join(" AND ")}` : ""}`;
  const total = sql
    .exec<{ n: number }>(`SELECT count(*) AS n ${from}`, ...joinArgs, ...args)
    .one().n;
  const dir = p.order === "asc" ? "ASC" : "DESC";
  const SORT: Record<string, string> = {
    created: "i.created_at",
    updated: UPDATED,
    comments: COMMENTS,
  };
  const sorted = p.sort !== undefined ? ownValue(SORT, p.sort) : undefined;
  const ranked = inMain !== undefined;
  const order =
    sorted !== undefined
      ? `${sorted} ${dir}`
      : ranked
        ? `coalesce(f.rank, 0) ${p.order === "asc" ? "DESC" : "ASC"}, ${UPDATED} DESC`
        : `${UPDATED} ${dir}`;
  const rows = sql
    .exec<Omit<IssueRow, "labels" | "assignees">>(
      `SELECT ${ROW_COLS}, ${ranked ? "coalesce(-f.rank, 0)" : "1.0"} AS score
       ${from} ORDER BY ${order}, i.number DESC LIMIT ? OFFSET ?`,
      ...joinArgs,
      ...args,
      p.limit,
      p.offset,
    )
    .toArray();
  return { total, rows: withPeople(sql, rows) };
}

/** Issues and pull requests by number, as search shows them (search/involve.ts snapshots). */
export function issueRows(sql: SqlStorage, numbers: number[]): IssueRow[] {
  if (numbers.length === 0) return [];
  const rows = sql
    .exec<Omit<IssueRow, "labels" | "assignees">>(
      `SELECT ${ROW_COLS}, 1.0 AS score FROM issues i LEFT JOIN reviews r ON r.id = i.number AND i.pull = 1
       WHERE i.number IN (SELECT value FROM json_each(?)) ORDER BY i.number`,
      JSON.stringify(numbers),
    )
    .toArray();
  return withPeople(sql, rows);
}

function withPeople(
  sql: SqlStorage,
  rows: Omit<IssueRow, "labels" | "assignees">[],
): IssueRow[] {
  if (rows.length === 0) return [];
  const list = JSON.stringify(rows.map((r) => r.number));
  const labels = new Map<number, { name: string; color: string }[]>();
  for (const l of sql.exec<{ issue: number; name: string; color: string }>(
    "SELECT il.issue, l.name, l.color FROM issue_labels il JOIN labels l ON l.id = il.label WHERE il.issue IN (SELECT value FROM json_each(?)) ORDER BY l.name",
    list,
  ))
    labels.set(l.issue, [
      ...(labels.get(l.issue) ?? []),
      { name: l.name, color: l.color },
    ]);
  const assignees = new Map<number, string[]>();
  for (const a of sql.exec<{ issue: number; login: string }>(
    "SELECT issue, login FROM issue_assignees WHERE issue IN (SELECT value FROM json_each(?)) ORDER BY login",
    list,
  ))
    assignees.set(a.issue, [...(assignees.get(a.issue) ?? []), a.login]);
  return rows.map((r) => ({
    ...r,
    labels: labels.get(r.number) ?? [],
    assignees: assignees.get(r.number) ?? [],
  }));
}

// ---- commits ----

export type CommitHit = {
  oid: string;
  author_date: number;
  committer_date: number;
  score: number;
};

/** A page of this repository's indexed commits matching `q`, and how many match. Display data comes from git. */
export function searchCommits(
  sql: SqlStorage,
  q: MetaQuery,
  p: Page,
): { total: number; rows: CommitHit[] } {
  const w: string[] = [];
  const args: unknown[] = [];
  const m = matchOf(q.words, undefined, ["message"]);
  let join = "";
  const joinArgs: unknown[] = [];
  if (m !== undefined) {
    join =
      "JOIN (SELECT rowid AS n, rank AS rank FROM commits_fts WHERE commits_fts MATCH ?) f ON f.n = t.id";
    joinArgs.push(m);
  }
  for (const [col, vals] of Object.entries(q.eq)) {
    const one = (v: string): string => {
      if (col === "sha") return (args.push(`${v}%`), "t.oid LIKE ?");
      if (col === "author" || col === "committer")
        return (args.push(v, v), `(t.${col}_name = ? OR t.${col}_email = ?)`);
      return (args.push(v), `t.${col} = ?`);
    };
    w.push(`(${vals.map(one).join(" OR ")})`);
  }
  for (const [col, r] of Object.entries(q.ranges))
    if (col === "author_date" || col === "committer_date")
      rangeSql(`t.${col}`, r, w, args);
  if (q.merge !== undefined) w.push(`t.parents ${q.merge ? ">" : "<="} 1`);
  const from = `FROM commit_index t ${join} ${w.length > 0 ? `WHERE ${w.join(" AND ")}` : ""}`;
  const total = sql
    .exec<{ n: number }>(`SELECT count(*) AS n ${from}`, ...joinArgs, ...args)
    .one().n;
  const dir = p.order === "asc" ? "ASC" : "DESC";
  const SORT: Record<string, string> = {
    "author-date": "t.author_date",
    "committer-date": "t.committer_date",
  };
  const sorted = p.sort !== undefined ? ownValue(SORT, p.sort) : undefined;
  const order =
    sorted !== undefined
      ? `${sorted} ${dir}`
      : m !== undefined
        ? `f.rank ${p.order === "asc" ? "DESC" : "ASC"}`
        : `t.committer_date ${dir}`;
  const rows = sql
    .exec<CommitHit>(
      `SELECT t.oid, t.author_date, t.committer_date, ${m !== undefined ? "-f.rank" : "1.0"} AS score ${from} ORDER BY ${order}, t.id DESC LIMIT ? OFFSET ?`,
      ...joinArgs,
      ...args,
      p.limit,
      p.offset,
    )
    .toArray();
  return { total, rows };
}

/** Insert `commits` (those already there are skipped); returns the ones that were new. */
export function addCommits(
  sql: SqlStorage,
  commits: EngineCommit[],
): EngineCommit[] {
  const added: EngineCommit[] = [];
  for (const c of commits) {
    const w = sql.exec(
      `INSERT OR IGNORE INTO commit_index (oid, author_name, author_email, author_date, committer_name, committer_email, committer_date, parents)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      c.oid,
      c.author.name.toLowerCase(),
      c.author.email.toLowerCase(),
      c.author.at,
      c.committer.name.toLowerCase(),
      c.committer.email.toLowerCase(),
      c.committer.at,
      c.parents.length,
    ).rowsWritten;
    if (w === 0) continue;
    added.push(c);
    sql.exec(
      "INSERT INTO commits_fts (rowid, message) VALUES (last_insert_rowid(), ?)",
      c.message,
    );
  }
  return added;
}

/** The commit walk: the tip whose history is indexed, and the walk in progress (walkTip and its frontier). */
export interface CommitWalk {
  indexedTip: string | null;
  walkTip: string | null;
  frontier: string[];
}

export function commitWalk(sql: SqlStorage): CommitWalk {
  const r = sql
    .exec<{
      indexed_tip: string | null;
      walk_tip: string | null;
      frontier: string | null;
    }>("SELECT * FROM commit_walk WHERE id = 1")
    .toArray()[0];
  let frontier: unknown;
  try {
    if (r?.frontier !== undefined && r.frontier !== null)
      frontier = JSON.parse(r.frontier);
  } catch {}
  // A walk in progress has a tip and a frontier; anything less is no walk.
  const walkTip = r?.walk_tip ?? null;
  const walking =
    walkTip !== null && Array.isArray(frontier) && frontier.length > 0;
  return {
    indexedTip: r?.indexed_tip ?? null,
    walkTip: walking ? walkTip : null,
    frontier: walking ? (frontier as string[]) : [],
  };
}

/**
 * One step of the walk toward `walkTip`, which read `commits` (at most a page) from the engine
 * starting at `frontier`. Compare-and-swap: the step applies only if the walk is still at
 * `frontier` (or, for `frontier = [walkTip]`, if no walk is in progress), so a duplicate
 * consumer's step is refused (`ok: false`).
 *
 * The indexed commits are closed under ancestry once a walk is done, so every unindexed commit
 * reachable from the tip is reachable through unindexed commits. The next frontier is the old one
 * plus the parents of the commits this page added, minus everything now indexed. The walk is done
 * when the frontier is empty; each step costs one page however deep the history is.
 * Runs in the caller's transaction.
 */
export function addCommitPage(
  sql: SqlStorage,
  walkTip: string,
  frontier: string[],
  commits: EngineCommit[],
): { ok: boolean; added: number; walk: CommitWalk } {
  const cur = commitWalk(sql);
  const same =
    cur.walkTip === walkTip &&
    cur.frontier.length === frontier.length &&
    cur.frontier.every((o, i) => o === frontier[i]);
  const fresh =
    cur.walkTip === null && frontier.length === 1 && frontier[0] === walkTip;
  if (!same && !fresh) return { ok: false, added: 0, walk: cur };
  const added = addCommits(sql, commits);
  const candidates = [
    ...new Set([...frontier, ...added.flatMap((c) => c.parents)]),
  ];
  const indexed = new Set(
    sql
      .exec<{ oid: string }>(
        "SELECT oid FROM commit_index WHERE oid IN (SELECT value FROM json_each(?))",
        JSON.stringify(candidates),
      )
      .toArray()
      .map((r) => r.oid),
  );
  const next = candidates.filter((o) => !indexed.has(o));
  const done = next.length === 0;
  sql.exec(
    `INSERT INTO commit_walk (id, indexed_tip, walk_tip, frontier) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET indexed_tip = COALESCE(excluded.indexed_tip, indexed_tip), walk_tip = excluded.walk_tip, frontier = excluded.frontier`,
    done ? walkTip : null,
    done ? null : walkTip,
    done ? null : JSON.stringify(next),
  );
  return { ok: true, added: added.length, walk: commitWalk(sql) };
}

// ---- code ----

/** One index segment, as the engine reports it. `key` is the full R2 key, `search/<key>/<name>.seg`. */
export interface Segment {
  key: string;
  docs: number;
  bytes: number;
}

/** The repository's code index: the default branch at commit `indexed`, as at most 8 segments. */
export interface Manifest {
  indexed: string;
  segments: Segment[];
  updatedAt: number;
  stats: Record<string, number> | null;
}

/** Superseded segments stay in R2 this long, so a query already reading them finishes. */
export const GRACE_MS = 15 * 60 * 1000;
/** R2's batched delete takes at most 1000 keys. */
const DELETE_MAX = 1000;

export function manifest(sql: SqlStorage): Manifest | undefined {
  const r = sql
    .exec<{
      indexed: string;
      segments: string;
      updated_at: number;
      stats: string | null;
    }>("SELECT * FROM code_index WHERE id = 1")
    .toArray()[0];
  return r !== undefined
    ? {
        indexed: r.indexed,
        segments: JSON.parse(r.segments) as Segment[],
        updatedAt: r.updated_at,
        stats:
          r.stats !== null
            ? (JSON.parse(r.stats) as Record<string, number>)
            : null,
      }
    : undefined;
}

/**
 * Replace the manifest if it is still at `expected` (null: not indexed yet). On success the
 * segments it no longer lists (`drop`) become garbage; on failure the new segments (`fresh`) do,
 * since nothing will ever reference them. Returns the garbage now past its grace period, which
 * the caller deletes from R2 in one batched delete. Runs in the caller's transaction.
 */
export function swapManifest(
  sql: SqlStorage,
  now: number,
  expected: string | null,
  next: {
    indexed: string;
    segments: Segment[];
    stats: Record<string, number> | null;
  },
  drop: string[],
  fresh: string[],
): { swapped: boolean; indexed: string | null; garbage: string[] } {
  const cur = manifest(sql)?.indexed ?? null;
  const swapped = cur === expected;
  if (swapped)
    sql.exec(
      "INSERT OR REPLACE INTO code_index (id, indexed, segments, updated_at, stats) VALUES (1, ?, ?, ?, ?)",
      next.indexed,
      JSON.stringify(next.segments),
      now,
      next.stats !== null ? JSON.stringify(next.stats) : null,
    );
  for (const k of swapped ? drop : fresh)
    sql.exec(
      "INSERT OR IGNORE INTO code_garbage (key, at) VALUES (?, ?)",
      k,
      now,
    );
  const garbage = dueGarbage(sql, now);
  forgetGarbage(sql, garbage);
  return { swapped, indexed: swapped ? next.indexed : cur, garbage };
}

/** Up to DELETE_MAX superseded segments past their grace period, oldest first. */
export function dueGarbage(sql: SqlStorage, now: number): string[] {
  return sql
    .exec<{ key: string }>(
      "SELECT key FROM code_garbage WHERE at <= ? ORDER BY at LIMIT ?",
      now - GRACE_MS,
      DELETE_MAX,
    )
    .toArray()
    .map((r) => r.key);
}

/** Segments deleted from R2: no longer garbage. */
export function forgetGarbage(sql: SqlStorage, keys: string[]): void {
  for (const k of keys) sql.exec("DELETE FROM code_garbage WHERE key = ?", k);
}

/**
 * When the oldest superseded segment's grace period ends, or null when there are none. The Repo
 * DO's alarm deletes them then (Repo.sweep), so a segment a force-push left behind leaves R2 even
 * if no later index run comes to collect it.
 */
export function nextGarbage(sql: SqlStorage): number | null {
  const at = sql
    .exec<{ at: number | null }>("SELECT min(at) AS at FROM code_garbage")
    .one().at;
  return at === null ? null : at + GRACE_MS;
}
