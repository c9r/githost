// Commit search's tables (migrations/search/0002-commits.sql): the commits indexed, their messages'
// FTS5 index, and the walk that fills them (commits-ops.ts).
import type { SqlStorage } from "@cloudflare/workers-types";
import type {
  CodeEngineCommit,
  SearchCommitItem,
} from "@githost/engine/contract";

/** A message is kept to this many characters: enough for any real one, bounded for a strange one. */
const MAX_MESSAGE = 16_384;

/** The walk: the tip whose history is indexed, and the walk in progress toward `walkTip`. */
interface Walk {
  readonly indexedTip: string | null;
  readonly walkTip: string | null;
  readonly frontier: readonly string[];
  /** Steps failed in a row since the last that read a page. */
  readonly failures: number;
  /** After a failure, no step before this (ms), whatever pushes come meanwhile. */
  readonly retryAt: number | undefined;
}

type WalkRow = {
  indexed_tip: string | null;
  walk_tip: string | null;
  frontier: string;
  failures: number;
  retry_at: number | null;
};

function parseOids(text: string): string[] {
  const v: unknown = JSON.parse(text);
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string")
    : [];
}

/** The walk, or the empty one before any. */
function selectWalk(sql: SqlStorage): Walk {
  const [r] = sql
    .exec<WalkRow>(
      "SELECT indexed_tip, walk_tip, frontier, failures, retry_at FROM commit_walk WHERE id = 1",
    )
    .toArray();
  return {
    indexedTip: r?.indexed_tip ?? null,
    walkTip: r?.walk_tip ?? null,
    frontier: r === undefined ? [] : parseOids(r.frontier),
    failures: r?.failures ?? 0,
    retryAt: r?.retry_at ?? undefined,
  };
}

function setWalk(sql: SqlStorage, w: Walk): void {
  sql.exec(
    `INSERT INTO commit_walk (id, indexed_tip, walk_tip, frontier, failures, retry_at) VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET indexed_tip = excluded.indexed_tip,
       walk_tip = excluded.walk_tip, frontier = excluded.frontier, failures = excluded.failures,
       retry_at = excluded.retry_at`,
    w.indexedTip,
    w.walkTip,
    JSON.stringify(w.frontier),
    w.failures,
    w.retryAt ?? null,
  );
}

/** Insert `commits`, those already indexed skipped. → the ones that were new. */
function insertCommits(
  sql: SqlStorage,
  commits: readonly CodeEngineCommit[],
): CodeEngineCommit[] {
  const added: CodeEngineCommit[] = [];
  for (const c of commits) {
    const r = sql
      .exec<{ id: number }>(
        `INSERT INTO commit_index (oid, tree, parents, author_name, author_email, author_date,
           committer_name, committer_email, committer_date, message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (oid) DO NOTHING RETURNING id`,
        c.oid,
        c.tree,
        JSON.stringify(c.parents),
        c.author.name,
        c.author.email,
        c.author.at,
        c.committer.name,
        c.committer.email,
        c.committer.at,
        c.message.slice(0, MAX_MESSAGE),
      )
      .toArray();
    if (r.length > 0) added.push(c);
  }
  // Full-text search holds the new messages' terms in memory and writes its segments when the
  // transaction commits, outside any statement, where no cursor counts the rows. A merge flushes them
  // first, inside this statement, so what the step writes is counted (and billed) as it's done;
  // a merge of one page does next to nothing more.
  if (added.length > 0)
    sql.exec("INSERT INTO commits_fts (commits_fts, rank) VALUES ('merge', 1)");
  return added;
}

/** Which of `oids` are indexed. */
function selectIndexed(sql: SqlStorage, oids: readonly string[]): Set<string> {
  return new Set(
    sql
      .exec<{ oid: string }>(
        "SELECT oid FROM commit_index WHERE oid IN (SELECT value FROM json_each(?))",
        JSON.stringify(oids),
      )
      .toArray()
      .map((r) => r.oid),
  );
}

/** A date range, in ms: from (inclusive) and to (exclusive), either open. */
interface Range {
  readonly from: number | null;
  readonly to: number | null;
}

/** A parsed commit query (commits-query.ts). */
interface CommitQuery {
  /** The FTS5 match over messages, each word quoted; "" for none. */
  readonly match: string;
  /** Each a column's value to equal, lowercased: name or email, or both (author:, committer:). */
  readonly people: readonly {
    readonly role: "author" | "committer";
    readonly field: "name" | "email" | "either";
    readonly value: string;
  }[];
  readonly dates: readonly {
    readonly role: "author" | "committer";
    readonly range: Range;
  }[];
  /** merge:true (more than one parent), merge:false, or either. */
  readonly merge: boolean | null;
  /** Id prefixes, lowercased: the commit's (hash:), a parent's, its tree's. */
  readonly hash: string | null;
  readonly parent: string | null;
  readonly tree: string | null;
}

type HitRow = {
  oid: string;
  tree: string;
  parents: string;
  author_name: string;
  author_email: string;
  author_date: number;
  committer_name: string;
  committer_email: string;
  committer_date: number;
  message: string;
  score: number;
};

/** `value%`, its LIKE wildcards escaped (with \). */
const prefix = (v: string): string => v.replace(/[\\%_]/g, "\\$&") + "%";

/**
 * A page of the indexed commits matching `q`, and how many match (counted to `cap`): best match
 * first, or by `sort`'s date in `order`; ties newest committed first.
 */
function searchCommits(
  sql: SqlStorage,
  q: CommitQuery,
  sort: "author-date" | "committer-date" | null,
  order: "asc" | "desc",
  offset: number,
  limit: number,
  cap: number,
): { readonly total: number; readonly items: SearchCommitItem[] } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const words = q.match !== "";
  if (words) {
    where.push(
      "t.id IN (SELECT rowid FROM commits_fts WHERE commits_fts MATCH ?)",
    );
    args.push(q.match);
  }
  for (const p of q.people) {
    const col = p.role === "author" ? "author" : "committer";
    if (p.field === "either") {
      where.push(`(lower(t.${col}_name) = ? OR lower(t.${col}_email) = ?)`);
      args.push(p.value, p.value);
    } else {
      where.push(`lower(t.${col}_${p.field}) = ?`);
      args.push(p.value);
    }
  }
  for (const d of q.dates) {
    const col = d.role === "author" ? "t.author_date" : "t.committer_date";
    if (d.range.from !== null) {
      where.push(col + " >= ?");
      args.push(d.range.from);
    }
    if (d.range.to !== null) {
      where.push(col + " < ?");
      args.push(d.range.to);
    }
  }
  if (q.merge !== null)
    where.push(
      q.merge
        ? "json_array_length(t.parents) > 1"
        : "json_array_length(t.parents) <= 1",
    );
  if (q.hash !== null) {
    where.push("t.oid LIKE ? ESCAPE '\\'");
    args.push(prefix(q.hash));
  }
  if (q.tree !== null) {
    where.push("t.tree LIKE ? ESCAPE '\\'");
    args.push(prefix(q.tree));
  }
  if (q.parent !== null) {
    where.push(
      "EXISTS (SELECT 1 FROM json_each(t.parents) WHERE value LIKE ? ESCAPE '\\')",
    );
    args.push(prefix(q.parent));
  }
  const filter = where.length > 0 ? "WHERE " + where.join(" AND ") : "";
  const [counted] = sql
    .exec<{ n: number }>(
      `SELECT count(*) AS n FROM (SELECT 1 FROM commit_index t ${filter} LIMIT ?)`,
      ...args,
      cap,
    )
    .toArray();
  const dir = order === "asc" ? "ASC" : "DESC";
  const by =
    sort === "author-date"
      ? `t.author_date ${dir}`
      : sort === "committer-date"
        ? `t.committer_date ${dir}`
        : words
          ? "f.rank ASC"
          : `t.committer_date ${dir}`;
  // The match's rank is FTS5's BM25 (lower is better): its negation is the score.
  const from = words
    ? `commit_index t JOIN (SELECT rowid AS n, rank FROM commits_fts WHERE commits_fts MATCH ?) f ON f.n = t.id`
    : "commit_index t";
  const items = sql
    .exec<HitRow>(
      `SELECT t.oid, t.tree, t.parents, t.author_name, t.author_email, t.author_date,
         t.committer_name, t.committer_email, t.committer_date, t.message,
         ${words ? "-f.rank" : "1.0"} AS score
       FROM ${from} ${filter}
       ORDER BY ${by}, t.committer_date DESC, t.id DESC LIMIT ? OFFSET ?`,
      ...(words ? [q.match] : []),
      ...args,
      limit,
      offset,
    )
    .toArray()
    .map((r): SearchCommitItem => ({
      oid: r.oid,
      tree: r.tree,
      parents: parseOids(r.parents),
      author: { name: r.author_name, email: r.author_email, at: r.author_date },
      committer: {
        name: r.committer_name,
        email: r.committer_email,
        at: r.committer_date,
      },
      message: r.message,
      score: r.score,
    }));
  return { total: counted?.n ?? 0, items };
}

export type { CommitQuery, Range, Walk };
export {
  MAX_MESSAGE,
  insertCommits,
  searchCommits,
  selectIndexed,
  selectWalk,
  setWalk,
};
