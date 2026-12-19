// The feed aspect's table: the Tenant's repositories' events, as ingest writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/feed/0001-feed.sql";
import migration0002 from "../../../migrations/feed/0002-window.sql";
import migration0003 from "../../../migrations/feed/0003-subject.sql";
import migration0004 from "../../../migrations/feed/0004-replaced.sql";
import migration0005 from "../../../migrations/feed/0005-words.sql";
import migration0006 from "../../../migrations/feed/0006-branches-and-tags.sql";
import migration0007 from "../../../migrations/feed/0007-mention-words.sql";
import migration0008 from "../../../migrations/feed/0008-ended-branches.sql";
import type { Migration } from "@githost/lib/migrate";
import { POSTED_SQL, type Excerpt } from "../../events/excerpt.ts";
import type * as Ingest from "../ingest/ingest.ts";
import type * as ReachSql from "../reach/reach-sql.ts";

const feedMigrations: readonly Migration[] = [
  { aspect: "feed", version: 1, name: "feed", sql: migration0001 },
  { aspect: "feed", version: 2, name: "window", sql: migration0002 },
  { aspect: "feed", version: 3, name: "subject", sql: migration0003 },
  { aspect: "feed", version: 4, name: "replaced", sql: migration0004 },
  { aspect: "feed", version: 5, name: "words", sql: migration0005 },
  { aspect: "feed", version: 6, name: "branches-and-tags", sql: migration0006 },
  { aspect: "feed", version: 7, name: "mention-words", sql: migration0007 },
  { aspect: "feed", version: 8, name: "ended-branches", sql: migration0008 },
];

function insertEvent(sql: SqlStorage, e: Ingest.FeedEvent): number {
  return sql
    .exec<{ readonly seq: number }>(
      "INSERT INTO feed_events " +
        "(at, repo_id, actor_id, kind, payload, involved, subject_kind, subject_id, title) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
      e.at,
      e.repoId,
      e.actorId,
      e.kind,
      JSON.stringify(e.payload),
      JSON.stringify(e.involved),
      e.subject?.kind ?? null,
      e.subject?.id ?? null,
      e.title,
    )
    .one().seq;
}

/** Replace the words on the one row that posted `subject` (a comment, a review), by its index. */
function rewordEvent(
  sql: SqlStorage,
  repoId: number,
  subject: Ingest.Subject,
  excerpt: Excerpt,
): void {
  sql.exec(
    "UPDATE feed_events SET payload = json_set(payload, '$.excerpt', json(?)) " +
      "WHERE repo_id = ? AND subject_kind = ? AND subject_id = ? AND " +
      POSTED_SQL,
    JSON.stringify(excerpt),
    repoId,
    subject.kind,
    subject.id,
  );
}

/** Every tag of a repository at once, as feed_replaced names them. */
const ALL_TAGS = "refs/tags/";

/** `ref` (or ALL_TAGS) of `repoId` was taken back as of feed row `seq`. */
function markReplaced(
  sql: SqlStorage,
  repoId: number,
  ref: string,
  seq: number,
): void {
  sql
    .exec(
      "INSERT INTO feed_replaced (repo_id, ref, seq) VALUES (?, ?, ?) " +
        "ON CONFLICT (repo_id, ref) DO UPDATE SET seq = excluded.seq RETURNING seq",
      repoId,
      ref,
      seq,
    )
    .toArray();
}

/** The feed row `ref` of `repoId` was last taken back at, or 0: one seek. */
function selectReplaced(sql: SqlStorage, repoId: number, ref: string): number {
  return (
    sql
      .exec<{ readonly seq: number }>(
        "SELECT seq FROM feed_replaced WHERE repo_id = ? AND ref = ?",
        repoId,
        ref,
      )
      .toArray()[0]?.seq ?? 0
  );
}

/** A removed repository's events go with it. */
function removeRepoEvents(sql: SqlStorage, repoId: number): number {
  sql
    .exec("DELETE FROM feed_replaced WHERE repo_id = ? RETURNING seq", repoId)
    .toArray();
  return sql
    .exec("DELETE FROM feed_events WHERE repo_id = ? RETURNING seq", repoId)
    .toArray().length;
}

/** A feed row with the reader's rank on its repository (0: not theirs, or the repository's gone). */
type EventRow = {
  readonly seq: number;
  readonly at: number;
  readonly repoId: number;
  readonly actorId: number | null;
  readonly kind: string;
  readonly payload: string;
  readonly subjectKind: string | null;
  readonly subjectId: string | null;
  readonly title: string | null;
  readonly rank: number;
  /** 1 where anyone reads the repository. */
  readonly open: number;
};

/**
 * The events before `before` (all, for null), newest first, at most `limit`, each with the reader's
 * rank: a page of the feed's own index, by seq or by (actor, seq).
 */
function eventsPage(
  sql: SqlStorage,
  q: {
    readonly before: number | null;
    readonly actorId: number | null;
    readonly repoId: number | null;
    readonly rank: ReachSql.RankSql;
    readonly limit: number;
  },
): EventRow[] {
  const where: string[] = [];
  const args: number[] = [];
  if (q.repoId !== null) {
    where.push("f.repo_id = ?");
    args.push(q.repoId);
  }
  if (q.before !== null) {
    where.push("f.seq < ?");
    args.push(q.before);
  }
  if (q.actorId !== null) {
    where.push("f.actor_id = ?");
    args.push(q.actorId);
  }
  return sql
    .exec<EventRow>(
      "SELECT f.seq, f.at, f.repo_id AS repoId, f.actor_id AS actorId, f.kind, f.payload, " +
        "f.subject_kind AS subjectKind, f.subject_id AS subjectId, f.title, " +
        "COALESCE((SELECT " +
        q.rank.sql +
        " FROM repos AS r WHERE r.repo_id = f.repo_id), 0) AS rank, " +
        "COALESCE((SELECT r.visibility = 'public' FROM repos AS r WHERE r.repo_id = f.repo_id), 0) AS open " +
        "FROM feed_events AS f" +
        (where.length === 0 ? "" : " WHERE " + where.join(" AND ")) +
        " ORDER BY f.seq DESC LIMIT ?",
      ...q.rank.args,
      ...args,
      q.limit,
    )
    .toArray();
}

/** The events after `after`, oldest first, at most `limit`, each with the reader's rank: the tail. */
function eventsAfter(
  sql: SqlStorage,
  q: {
    readonly after: number;
    readonly actorId: number | null;
    readonly repoId: number | null;
    readonly rank: ReachSql.RankSql;
    readonly limit: number;
  },
): EventRow[] {
  const where = ["f.seq > ?"];
  const args = [q.after];
  if (q.repoId !== null) {
    where.push("f.repo_id = ?");
    args.push(q.repoId);
  }
  if (q.actorId !== null) {
    where.push("f.actor_id = ?");
    args.push(q.actorId);
  }
  return sql
    .exec<EventRow>(
      "SELECT f.seq, f.at, f.repo_id AS repoId, f.actor_id AS actorId, f.kind, f.payload, " +
        "f.subject_kind AS subjectKind, f.subject_id AS subjectId, f.title, " +
        "COALESCE((SELECT " +
        q.rank.sql +
        " FROM repos AS r WHERE r.repo_id = f.repo_id), 0) AS rank, " +
        "COALESCE((SELECT r.visibility = 'public' FROM repos AS r WHERE r.repo_id = f.repo_id), 0) AS open " +
        "FROM feed_events AS f" +
        " WHERE " +
        where.join(" AND ") +
        " ORDER BY f.seq ASC LIMIT ?",
      ...q.rank.args,
      ...args,
      q.limit,
    )
    .toArray();
}

/** The newest event's seq and time; zeros before the first. */
function selectHead(sql: SqlStorage): { seq: number; at: number } {
  return (
    sql
      .exec<{ readonly seq: number; readonly at: number }>(
        "SELECT seq, at FROM feed_events ORDER BY seq DESC LIMIT 1",
      )
      .toArray()[0] ?? { seq: 0, at: 0 }
  );
}

/** The oldest seq retention kept (0: nothing pruned yet). */
function selectLowSeq(sql: SqlStorage): number {
  return (
    sql
      .exec<{ readonly lowSeq: number }>(
        "SELECT low_seq AS lowSeq FROM feed_window WHERE id = 1",
      )
      .toArray()[0]?.lowSeq ?? 0
  );
}

/**
 * The repositories here an account holds a grant on, directly or through a team, each once: those
 * `only` names (null: every one).
 */
function grantedRepos(
  sql: SqlStorage,
  accountId: number,
  only: readonly number[] | null,
): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT repo_id FROM access WHERE account_id = ? " +
        "UNION SELECT g.repo_id FROM team_members AS m " +
        "JOIN team_grants AS g ON g.team_id = m.team_id WHERE m.account_id = ?)" +
        (only === null
          ? ""
          : " WHERE repo_id IN (SELECT value FROM json_each(?))"),
      accountId,
      accountId,
      ...(only === null ? [] : [JSON.stringify(only)]),
    )
    .one().n;
}

/** A repository here an account holds a grant on, as the reader sees it named. */
type SharedRepoRow = {
  readonly repoId: number;
  readonly name: string;
  readonly owner: string;
  /** Its strongest grant: 3 admin, 2 write or maintain, 1 read or triage. */
  readonly level: number;
};

/**
 * The repositories here `accountId` holds a grant on, directly or through a team, that the reader
 * sees (`rank` above 0, and among `granted` unless that's null), by name, at most `limit`, each once
 * with its strongest grant. Local SQL: an index walk of the account's grants.
 */
function sharedRepos(
  sql: SqlStorage,
  accountId: number,
  rank: ReachSql.RankSql,
  granted: readonly number[] | null,
  limit: number,
): SharedRepoRow[] {
  return sql
    .exec<SharedRepoRow>(
      "SELECT r.repo_id AS repoId, r.name, o.login AS owner, MAX(CASE g.role " +
        "WHEN 'admin' THEN 3 WHEN 'maintain' THEN 2 WHEN 'write' THEN 2 ELSE 1 END) AS level " +
        "FROM (SELECT repo_id, role FROM access WHERE account_id = ? " +
        "UNION ALL SELECT t.repo_id, t.role FROM team_members AS m " +
        "JOIN team_grants AS t ON t.team_id = m.team_id WHERE m.account_id = ?) AS g " +
        "JOIN repos AS r ON r.repo_id = g.repo_id JOIN accounts AS o ON o.account_id = r.owner_id " +
        "WHERE (" +
        rank.sql +
        ") > 0" +
        (granted === null
          ? ""
          : " AND r.repo_id IN (SELECT value FROM json_each(?))") +
        " GROUP BY r.repo_id ORDER BY r.name, r.repo_id LIMIT ?",
      accountId,
      accountId,
      ...rank.args,
      ...(granted === null ? [] : [JSON.stringify(granted)]),
      limit,
    )
    .toArray();
}

/**
 * Prune the oldest events from before `cutoff`, at most `limit`, by seq: every seq below the window's
 * new low goes, so a cursor below it is 410, never a page with holes. How many went.
 */
function pruneEvents(sql: SqlStorage, cutoff: number, limit: number): number {
  const oldest = sql
    .exec<{ readonly seq: number; readonly at: number }>(
      "SELECT seq, at FROM feed_events ORDER BY seq LIMIT ?",
      limit,
    )
    .toArray();
  let through = 0;
  let throughAt = 0;
  for (const r of oldest) {
    if (r.at >= cutoff) break;
    through = r.seq;
    throughAt = r.at;
  }
  if (through === 0) return 0;
  // A mark at or before the window's new low has no event left to speak of.
  sql
    .exec(
      "DELETE FROM feed_replaced WHERE (repo_id, ref) IN " +
        "(SELECT repo_id, ref FROM feed_replaced WHERE seq <= ? ORDER BY seq LIMIT ?) RETURNING seq",
      through,
      limit,
    )
    .toArray();
  const gone = sql
    .exec("DELETE FROM feed_events WHERE seq <= ? RETURNING seq", through)
    .toArray().length;
  sql
    .exec(
      "INSERT INTO feed_window (id, low_seq, low_at) VALUES (1, ?, ?) " +
        "ON CONFLICT (id) DO UPDATE SET low_seq = MAX(feed_window.low_seq, excluded.low_seq), " +
        "low_at = excluded.low_at RETURNING id",
      through + 1,
      throughAt,
    )
    .toArray();
  return gone;
}

/** Whether any event is held (retention keeps running while one is). */
function anyEvents(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM feed_events LIMIT 1").toArray().length > 0;
}

export type { EventRow, SharedRepoRow };
export {
  ALL_TAGS,
  feedMigrations as migrations,
  markReplaced,
  selectReplaced,
  grantedRepos,
  sharedRepos,
  anyEvents,
  eventsPage,
  pruneEvents,
  insertEvent,
  rewordEvent as reword,
  removeRepoEvents,
  eventsAfter,
  selectHead,
  selectLowSeq,
};
