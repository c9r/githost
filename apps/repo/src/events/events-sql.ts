// The events aspect's tables. Every aspect's write appends its events here, in its own transaction,
// with `append`. Delivery (the ordered stream to the Tenant, and webhooks) reads from a cursor.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/events/0001-events.sql";
import migration0002 from "../../migrations/events/0002-words.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Events from "./events.ts";

const eventsMigrations: readonly Migration[] = [
  { aspect: "events", version: 1, name: "events", sql: migration0001 },
  { aspect: "events", version: 2, name: "words", sql: migration0002 },
];

type EventRow = {
  readonly seq: number;
  readonly type: string;
  readonly actorId: number | null;
  readonly actorOwnerId: number | null;
  readonly subjectKind: Events.SubjectKind;
  readonly subjectId: string;
  readonly payload: string;
  readonly mentions: string | null;
  readonly at: number;
};

/** Append an event; its seq. Call inside the transaction of the write it records. */
function appendEvent(sql: SqlStorage, event: Events.Def, now: number): number {
  return sql
    .exec<{ seq: number }>(
      "INSERT INTO repo_events (type, actor_id, actor_owner_id, subject_kind, subject_id, payload, mentions, at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
      event.type,
      event.actor?.accountId ?? null,
      event.actor?.ownerId ?? null,
      event.subject.kind,
      event.subject.id,
      JSON.stringify(event.payload),
      event.mentions === undefined || event.mentions.length === 0
        ? null
        : JSON.stringify(event.mentions),
      now,
    )
    .one().seq;
}

function fromEventRow(row: EventRow): Events.Val {
  const payload: unknown = JSON.parse(row.payload);
  const mentions: unknown =
    row.mentions === null ? [] : JSON.parse(row.mentions);
  return {
    seq: row.seq,
    // Written by appendEvent from a typed Def, so the stored type has its dot.
    type: row.type as Events.Def["type"],
    actor:
      row.actorId === null
        ? null
        : { accountId: row.actorId, ownerId: row.actorOwnerId },
    subject: { kind: row.subjectKind, id: row.subjectId },
    payload:
      typeof payload === "object" && payload !== null && !Array.isArray(payload)
        ? (payload as Events.Def["payload"])
        : {},
    mentions: Array.isArray(mentions)
      ? mentions.filter((m): m is number => typeof m === "number")
      : [],
    at: row.at,
  };
}

/** Events after `after`, oldest first, at most `limit`. */
function selectEventsAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): Events.Val[] {
  return sql
    .exec<EventRow>(
      "SELECT seq, type, actor_id AS actorId, actor_owner_id AS actorOwnerId, subject_kind AS subjectKind, " +
        "subject_id AS subjectId, payload, mentions, at FROM repo_events WHERE seq > ? ORDER BY seq LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map(fromEventRow);
}

/**
 * The kinds a prune takes: the many, each with who did it and when in a table nothing expires. Every
 * other kind stays for good, since for some this log is all there is: who changed a protection rule,
 * a webhook, a release, a label or the repository's settings, and who edited or deleted a comment.
 * Add a kind only with the table that has its record.
 */
const RECORDED_ELSEWHERE: readonly Events.Def["type"][] = [
  // ref_log
  "refs.pushed",
  // ci_runs, ci_checks (jobs too), ci_suites, ci_statuses
  "runs.requested",
  "runs.in_progress",
  "runs.completed",
  "jobs.queued",
  "jobs.waiting",
  "jobs.in_progress",
  "jobs.completed",
  "suites.completed",
  "checks.created",
  "checks.completed",
  "statuses.created",
  // issues, comments, reviews, review_comments
  "issues.opened",
  "issues.comment_created",
  "pulls.opened",
  "pulls.synchronized",
  "pulls.review_submitted",
  "pulls.review_comment_created",
];

/**
 * Read at most `limit` events on from `after`, those from before `cutoff`, and delete the ones
 * RECORDED_ELSEWHERE: the last seq read, or null when there was none to read. What stays is read
 * once, so a step costs a page however much the log keeps. The newest isn't read whatever its age,
 * since its seq says where a restore's numbering goes on from.
 */
function pruneEvents(
  sql: SqlStorage,
  after: number,
  cutoff: number,
  limit: number,
): number | null {
  const { last } = sql
    .exec<{ readonly last: number | null }>(
      "SELECT MAX(seq) AS last FROM (SELECT seq, at FROM repo_events WHERE seq > ? AND seq < " +
        "(SELECT MAX(seq) FROM repo_events) ORDER BY seq LIMIT ?) WHERE at < ?",
      after,
      limit,
      cutoff,
    )
    .one();
  if (last === null) return null;
  sql.exec(
    "DELETE FROM repo_events WHERE seq > ? AND seq <= ? AND type IN (SELECT value FROM json_each(?))",
    after,
    last,
    JSON.stringify(RECORDED_ELSEWHERE),
  );
  return last;
}

/** Whether the log holds anything after `after` that a prune will read in time. */
function anyToPrune(sql: SqlStorage, after: number): boolean {
  return (
    sql
      .exec("SELECT 1 FROM repo_events WHERE seq > ? LIMIT 2", after)
      .toArray().length === 2
  );
}

/** The newest seq, or 0. */
function selectLastSeq(sql: SqlStorage): number {
  return (
    sql
      .exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM repo_events")
      .one().seq ?? 0
  );
}

/** What whoever did an event was here, as it was recorded, for register.ts's hooks. */
function standingOf(sql: SqlStorage, by: Events.By): Events.Standing {
  return Acts.standingOf(ActsSql.select(sql, by.act), by.foreign);
}

export type { EventRow as Row };
export {
  standingOf,
  eventsMigrations as migrations,
  appendEvent as append,
  selectEventsAfter as selectAfter,
  selectLastSeq as lastSeq,
  pruneEvents as prune,
  anyToPrune,
};
