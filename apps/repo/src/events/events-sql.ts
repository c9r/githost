// The events aspect's tables. Every aspect's write appends its events here, in its own transaction,
// with `append`. Delivery (the ordered stream to the Tenant, and webhooks) reads from a cursor.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../migrations/events/0001-events.sql";
import migration0002 from "../../migrations/events/0002-words.sql";
import migration0003 from "../../migrations/events/0003-mention-words.sql";
import migration0004 from "../../migrations/events/0004-tenant.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Events from "./events.ts";

const eventsMigrations: readonly Migration[] = [
  { aspect: "events", version: 1, name: "events", sql: migration0001 },
  { aspect: "events", version: 2, name: "words", sql: migration0002 },
  { aspect: "events", version: 3, name: "mention-words", sql: migration0003 },
  { aspect: "events", version: 4, name: "tenant", sql: migration0004 },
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

/** The payer's Tenant and the transfer generation an event was written under: where its stream goes. */
interface Payer {
  readonly tenantId: number;
  readonly epoch: number;
}

/**
 * The seq the next append will take: AUTOINCREMENT's, so it's known before the row is written (a
 * write's items name their event by it). One read.
 */
function selectNextSeq(sql: SqlStorage): number {
  return (
    (sql
      .exec<{ seq: number }>(
        "SELECT seq FROM sqlite_sequence WHERE name = 'repo_events'",
      )
      .toArray()[0]?.seq ?? 0) + 1
  );
}

/**
 * Append an event at `seq` (selectNextSeq's); its seq. Call inside the transaction of the write it
 * records. `payer`: the repository's Tenant and generation as the write left them (none before the
 * repository's row). `sends`: what it means to each destination, for the fan-out (replication-ops.ts).
 */
function appendEvent(
  sql: SqlStorage,
  event: Events.Def,
  now: number,
  payer: Payer | undefined,
  seq?: number,
  sends?: readonly object[],
): number {
  return sql
    .exec<{ seq: number }>(
      "INSERT INTO repo_events (seq, type, actor_id, actor_owner_id, subject_kind, subject_id, payload, mentions, at, tenant_id, epoch, sends) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
      seq ?? null,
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
      payer?.tenantId ?? 0,
      payer?.epoch ?? 0,
      sends === undefined || sends.length === 0 ? null : JSON.stringify(sends),
    )
    .one().seq;
}

/**
 * Append the stream's own put (replication-ops.ts): an item bound for one destination, carried on the
 * log so it goes in the log's order. Machinery, not an event: no reader of events sees it.
 */
function appendPut(
  sql: SqlStorage,
  sends: readonly object[],
  now: number,
  payer: Payer,
): number {
  return sql
    .exec<{ seq: number }>(
      "INSERT INTO repo_events (type, subject_kind, subject_id, payload, at, tenant_id, epoch, sends) " +
        "VALUES ('stream.put', 'repo', '', '{}', ?, ?, ?, ?) RETURNING seq",
      now,
      payer.tenantId,
      payer.epoch,
      JSON.stringify(sends),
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

/** An event as the fan-out reads it: with the payer it was written under, and what it sends. */
type LoggedEvent = Events.Val & {
  readonly payer: Payer;
  readonly sends: readonly unknown[];
};

const COLUMNS =
  "seq, type, actor_id AS actorId, actor_owner_id AS actorOwnerId, subject_kind AS subjectKind, " +
  "subject_id AS subjectId, payload, mentions, at";

/** The log after `after` for the fan-out, oldest first, at most `limit`: stream puts included. */
function selectLogAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): LoggedEvent[] {
  return sql
    .exec<EventRow & { tenantId: number; epoch: number; sends: string | null }>(
      "SELECT " +
        COLUMNS +
        ", tenant_id AS tenantId, epoch, sends FROM repo_events WHERE seq > ? ORDER BY seq LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => {
      const sends: unknown = r.sends === null ? [] : JSON.parse(r.sends);
      return {
        ...fromEventRow(r),
        payer: { tenantId: r.tenantId, epoch: r.epoch },
        sends: Array.isArray(sends) ? (sends as unknown[]) : [],
      };
    });
}

/**
 * Events after `after`, oldest first, at most `limit`. The stream's own puts (`stream.put`) are
 * machinery, not events, and aren't among them.
 */
function selectEventsAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): Events.Val[] {
  return sql
    .exec<EventRow>(
      "SELECT " +
        COLUMNS +
        " FROM repo_events WHERE seq > ? AND type != 'stream.put' ORDER BY seq LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map(fromEventRow);
}

/**
 * The payer the newest row was written under: the one before a transfer. Undefined when the row
 * doesn't say (tenant 0: written before the log kept it).
 */
function selectLastPayer(sql: SqlStorage): Payer | undefined {
  const last = sql
    .exec<{ tenantId: number; epoch: number }>(
      "SELECT tenant_id AS tenantId, epoch FROM repo_events ORDER BY seq DESC LIMIT 1",
    )
    .toArray()[0];
  return last === undefined || last.tenantId === 0 ? undefined : last;
}

/** A page of the log past its window, oldest first, raw: what a segment keeps. */
type ExpiredRow = EventRow & {
  readonly tenantId: number;
  readonly epoch: number;
};

/**
 * The oldest rows at or before `through` written before `before`, at most `limit`: one read of the
 * key's range, stopping at the first row that's still in the window. Never the newest row, so the
 * table always knows its last seq.
 */
function selectExpired(
  sql: SqlStorage,
  through: number,
  before: number,
  limit: number,
): ExpiredRow[] {
  const out: ExpiredRow[] = [];
  for (const row of sql
    .exec<ExpiredRow>(
      "SELECT " +
        COLUMNS +
        ", tenant_id AS tenantId, epoch FROM repo_events WHERE seq <= ? " +
        "AND seq < (SELECT MAX(seq) FROM repo_events) ORDER BY seq LIMIT ?",
      through,
      limit,
    )
    .toArray()) {
    if (row.at >= before) break;
    out.push(row);
  }
  return out;
}

/** When the oldest row was written; undefined for an empty log. */
function selectOldestAt(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ at: number }>("SELECT at FROM repo_events ORDER BY seq LIMIT 1")
    .toArray()[0]?.at;
}

/**
 * Forget what rows after `after`, through `through`, sent, once the fan-out has gone through them:
 * a comment's words leave the log with the send, as they left the outbox (words.test.ts). A W per
 * row that sent anything.
 */
function sent(sql: SqlStorage, after: number, through: number): void {
  if (through <= after) return;
  sql.exec(
    "UPDATE repo_events SET sends = NULL WHERE seq > ? AND seq <= ? AND sends IS NOT NULL",
    after,
    through,
  );
}

/** A segment in R2 holds rows `first`..`last`: index it and delete them, in the caller's transaction. */
function segmented(
  sql: SqlStorage,
  segment: {
    readonly first: number;
    readonly last: number;
    readonly firstAt: number;
    readonly lastAt: number;
    readonly events: number;
    readonly key: string;
  },
): void {
  sql.exec(
    "INSERT INTO event_segments (first_seq, last_seq, first_at, last_at, events, key) VALUES (?, ?, ?, ?, ?, ?)",
    segment.first,
    segment.last,
    segment.firstAt,
    segment.lastAt,
    segment.events,
    segment.key,
  );
  sql.exec(
    "DELETE FROM repo_events WHERE seq >= ? AND seq <= ?",
    segment.first,
    segment.last,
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

export type { EventRow as Row, ExpiredRow, LoggedEvent, Payer };
export {
  standingOf,
  eventsMigrations as migrations,
  appendEvent as append,
  appendPut,
  selectNextSeq as nextSeq,
  selectEventsAfter as selectAfter,
  selectLogAfter as logAfter,
  selectLastSeq as lastSeq,
  selectLastPayer as lastPayer,
  selectExpired,
  selectOldestAt,
  segmented,
  sent,
};
