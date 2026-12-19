// The timeline aspect's table (migrations/timeline): the messages its agents sent and received. A
// row is added once (by message, agent and direction); only when the agent heard one it received is
// set after, once.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/timeline/0001-messages.sql";
import migration0002 from "../../../migrations/timeline/0002-sessions.sql";
import migration0003 from "../../../migrations/timeline/0003-steering.sql";
import migration0004 from "../../../migrations/timeline/0004-session-by.sql";
import migration0005 from "../../../migrations/timeline/0005-session-remote-control.sql";
import via0001 from "../../../migrations/message-via/0001-via.sql";
import causes0001 from "../../../migrations/timeline-causes/0001-failed-causes.sql";
import type * as Ingest from "../ingest/ingest.ts";
import type * as Status from "../status/status.ts";
import type * as Timeline from "./timeline.ts";

const timelineMigrations: readonly Migration[] = [
  { aspect: "timeline", version: 1, name: "messages", sql: migration0001 },
  { aspect: "timeline", version: 2, name: "sessions", sql: migration0002 },
  { aspect: "timeline", version: 3, name: "steering", sql: migration0003 },
  { aspect: "timeline", version: 4, name: "session-by", sql: migration0004 },
  {
    aspect: "timeline",
    version: 5,
    name: "session-remote-control",
    sql: migration0005,
  },
  // A column of timeline_message: an aspect of its own, after the table it adds to.
  { aspect: "message-via", version: 1, name: "via", sql: via0001 },
];

/**
 * Failed turns' stored words made causes: an aspect of its own, after timeline's, so it runs on
 * every object whatever numbers that aspect's record already holds. Append only.
 */
const causesMigrations: readonly Migration[] = [
  {
    aspect: "timeline-causes",
    version: 1,
    name: "failed-causes",
    sql: causes0001,
  },
];

type MessageRow = {
  readonly seq: number;
  readonly at: number;
  readonly accountId: number;
  readonly direction: "sent" | "received";
  readonly fromId: number;
  readonly fromKind: Timeline.AccountKind;
  readonly toId: number;
  readonly toKind: Timeline.AccountKind;
  readonly text: string;
  readonly session: string | null;
  readonly via: string | null;
  readonly steering: number;
  readonly heardAt: number | null;
  readonly heardIn: string | null;
};

const COLUMNS =
  "seq, at, account_id AS accountId, direction, from_id AS fromId, from_kind AS fromKind, " +
  "to_id AS toId, to_kind AS toKind, text, session, via, steering, heard_at AS heardAt, " +
  "heard_in AS heardIn";

/** One message for one agent; nothing when it's already there. True when it was new. */
function insertMessage(sql: SqlStorage, m: Timeline.Recorded): boolean {
  return (
    sql
      .exec(
        "INSERT INTO timeline_message (message_id, account_id, direction, other_id, at, from_id, " +
          "from_kind, to_id, to_kind, text, session, via, steering) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT (message_id, account_id, direction) DO NOTHING RETURNING seq",
        m.id,
        m.accountId,
        m.direction,
        m.direction === "sent" ? m.toId : m.fromId,
        m.at,
        m.fromId,
        m.fromKind,
        m.toId,
        m.toKind,
        m.text,
        m.session,
        m.via,
        m.direction === "received" && m.steering ? 1 : 0,
      )
      .toArray().length > 0
  );
}

/** Whether a message of `accountId`'s, either way, is kept here from before `at`. */
function spokeBefore(sql: SqlStorage, accountId: number, at: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM timeline_message WHERE account_id = ? AND at < ? LIMIT 1",
        accountId,
        at,
      )
      .toArray().length > 0
  );
}

/** The agent heard a message it received: the first time only. */
function hear(sql: SqlStorage, h: Timeline.Heard): void {
  sql.exec(
    "UPDATE timeline_message SET heard_at = ?, heard_in = ? WHERE message_id = ? " +
      "AND account_id = ? AND direction = 'received' AND heard_at IS NULL",
    h.at,
    h.session,
    h.id,
    h.accountId,
  );
}

/** How many steering notes `accountId` hasn't heard: the partial index timeline_message_unheard. */
function countUnheard(sql: SqlStorage, accountId: number): number {
  return (
    sql
      .exec<{ readonly n: number }>(
        "SELECT count(*) AS n FROM timeline_message INDEXED BY timeline_message_unheard " +
          "WHERE account_id = ? AND direction = 'received' AND steering = 1 AND heard_at IS NULL",
        accountId,
      )
      .toArray()[0]?.n ?? 0
  );
}

/** An agent's messages from a time up to, and not at, another. */
type Span = readonly [accountId: number, from: number, to: number];

/**
 * The messages of `spans` (the caller bounds them), or of those with `other` alone, or only the
 * steering notes they received, older than `before` by (at, seq), newest first.
 */
function selectMessages(
  sql: SqlStorage,
  spans: readonly Span[],
  other: number | null,
  steering: boolean,
  before: readonly [number, number],
  limit: number,
): MessageRow[] {
  return sql
    .exec<MessageRow>(
      "SELECT " +
        COLUMNS +
        " FROM json_each(?) AS span CROSS JOIN timeline_message " +
        "WHERE account_id = json_extract(span.value, '$[0]') " +
        "AND at >= json_extract(span.value, '$[1]') AND at < json_extract(span.value, '$[2]')" +
        (other === null ? "" : " AND other_id = ?") +
        (steering ? " AND direction = 'received' AND steering = 1" : "") +
        " AND (at, seq) < (?, ?) ORDER BY at DESC, seq DESC LIMIT ?",
      JSON.stringify(spans),
      ...(other === null ? [] : [other]),
      ...before,
      limit,
    )
    .toArray();
}

type ActRow = {
  readonly seq: number;
  readonly at: number;
  readonly agentId: number;
  /** The entry as it was written (lib's Audit.Entry, from whichever version wrote it). */
  readonly entry: string;
};

/**
 * What was done to `agentIds` (the caller bounds them), as the audit log's copies here have it
 * (auth's entries `on` an agent), older than `before` by (at, seq), newest first. One range of the
 * log's index on `on` per agent; an agent's acts are few (made, goals, stops, funds), so its range
 * is sorted by when, not read in order.
 */
function selectActsOf(
  sql: SqlStorage,
  agentIds: readonly number[],
  /** Only acts of these `what`s; empty for every act. */
  what: readonly string[],
  before: readonly [number, number],
  limit: number,
): ActRow[] {
  return sql
    .exec<ActRow>(
      "SELECT seq, json_extract(entry, '$.at') AS at, json_extract(entry, '$.on.id') AS agentId, " +
        "entry FROM audit_log WHERE json_extract(entry, '$.on.kind') = 'agent' " +
        "AND json_extract(entry, '$.on.id') IN (SELECT value FROM json_each(?)) " +
        "AND (? = '[]' OR json_extract(entry, '$.what') IN (SELECT value FROM json_each(?))) " +
        "AND (json_extract(entry, '$.at'), seq) < (?, ?) ORDER BY at DESC, seq DESC LIMIT ?",
      JSON.stringify(agentIds),
      JSON.stringify(what),
      JSON.stringify(what),
      ...before,
      limit,
    )
    .toArray();
}

type SessionRow = {
  readonly seq: number;
  readonly at: number;
  readonly accountId: number;
  readonly session: string;
  readonly moment: Ingest.SessionMoment;
  readonly why: Ingest.SessionWhy | null;
  readonly until: number | null;
  readonly detail: string | null;
  readonly byId: number | null;
};

/** Keep a moment of an agent's session, as its Account delivered it (once: the stream is ordered and acked). */
function insertSession(sql: SqlStorage, e: Ingest.AccountSessionEvent): void {
  sql.exec(
    "INSERT INTO timeline_session (account_id, session, moment, why, until, detail, by_id, at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    e.accountId,
    e.session,
    e.moment,
    e.why,
    e.until,
    e.detail,
    e.by,
    e.at,
  );
}

/**
 * An agent's newest session moment, whichever session: one seek of timeline_session_at. Null when
 * none is known.
 */
function selectAgentNow(
  sql: SqlStorage,
  accountId: number,
): Status.AgentNow | null {
  const row = sql
    .exec<SessionRow>(
      "SELECT seq, at, account_id AS accountId, session, moment, why, until, detail, by_id AS byId " +
        "FROM timeline_session INDEXED BY timeline_session_at WHERE account_id = ? " +
        "ORDER BY at DESC, seq DESC LIMIT 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined
    ? null
    : {
        session: row.session,
        moment: row.moment,
        why: row.why,
        until: row.until,
        detail: row.detail,
        by: row.byId,
        at: row.at,
      };
}

/** The session moments of `accountIds` (the caller bounds them), older than `before` by (at, seq), newest first. */
function selectSessions(
  sql: SqlStorage,
  accountIds: readonly number[],
  before: readonly [number, number],
  limit: number,
): SessionRow[] {
  return sql
    .exec<SessionRow>(
      "SELECT seq, at, account_id AS accountId, session, moment, why, until, detail, by_id AS byId " +
        "FROM timeline_session WHERE account_id IN (SELECT value FROM json_each(?)) " +
        "AND (at, seq) < (?, ?) ORDER BY at DESC, seq DESC LIMIT ?",
      JSON.stringify(accountIds),
      ...before,
      limit,
    )
    .toArray();
}

/** Whether `accountId` has a message with `other`, either way: one index seek. */
function spokeWith(sql: SqlStorage, accountId: number, other: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM timeline_message WHERE account_id = ? AND other_id = ? LIMIT 1",
        accountId,
        other,
      )
      .toArray().length > 0
  );
}

export type { ActRow, MessageRow, SessionRow, Span };
export {
  countUnheard,
  hear,
  insertMessage,
  insertSession,
  spokeBefore,
  selectAgentNow,
  selectSessions,
  selectActsOf,
  selectMessages,
  spokeWith,
  causesMigrations,
  timelineMigrations as migrations,
};
