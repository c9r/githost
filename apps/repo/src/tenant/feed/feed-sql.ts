// The feed aspect's table: the Tenant's repositories' events, as ingest writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/feed/0001-feed.sql";
import migration0002 from "../../../migrations/feed/0002-window.sql";
import migration0003 from "../../../migrations/feed/0003-subject.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Ingest from "../ingest/ingest.ts";
import type * as ReachSql from "../reach/reach-sql.ts";

const feedMigrations: readonly Migration[] = [
  { aspect: "feed", version: 1, name: "feed", sql: migration0001 },
  { aspect: "feed", version: 2, name: "window", sql: migration0002 },
  { aspect: "feed", version: 3, name: "subject", sql: migration0003 },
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

/** A removed repository's events go with it. */
function removeRepoEvents(sql: SqlStorage, repoId: number): number {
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
        " FROM repos AS r WHERE r.repo_id = f.repo_id), 0) AS rank FROM feed_events AS f" +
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
        " FROM repos AS r WHERE r.repo_id = f.repo_id), 0) AS rank FROM feed_events AS f" +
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
 * Each agent's events, counted to at most `cap` over its own index (so the count is bounded, and
 * `cap` reads as "at least"), and its latest event's time.
 */
function agentActivity(
  sql: SqlStorage,
  agentId: number,
  cap: number,
): {
  events: number;
  lastAt: number | null;
  lastPushAt: number | null;
  repos: number;
} {
  const events = sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM feed_events WHERE actor_id = ? LIMIT ?)",
      agentId,
      cap,
    )
    .one().n;
  const lastAt =
    sql
      .exec<{ readonly at: number }>(
        "SELECT at FROM feed_events WHERE actor_id = ? ORDER BY seq DESC LIMIT 1",
        agentId,
      )
      .toArray()[0]?.at ?? null;
  const lastPushAt =
    sql
      .exec<{ readonly at: number }>(
        "SELECT at FROM feed_events WHERE actor_id = ? AND kind = 'refs.pushed' " +
          "ORDER BY seq DESC LIMIT 1",
        agentId,
      )
      .toArray()[0]?.at ?? null;
  // Direct grants and its teams' grants, each repository once.
  const repos = sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT repo_id FROM access WHERE account_id = ? " +
        "UNION SELECT g.repo_id FROM team_members AS m " +
        "JOIN team_grants AS g ON g.team_id = m.team_id WHERE m.account_id = ?)",
      agentId,
      agentId,
    )
    .one().n;
  return { events, lastAt, lastPushAt, repos };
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

export type { EventRow };
export {
  feedMigrations as migrations,
  agentActivity,
  anyEvents,
  eventsPage,
  pruneEvents,
  insertEvent,
  removeRepoEvents,
  eventsAfter,
  selectHead,
  selectLowSeq,
};
