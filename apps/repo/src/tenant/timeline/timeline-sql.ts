// The timeline aspect's table (migrations/timeline): the messages its agents sent and received. A
// row is added once (by message, agent and direction) and never changes.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/timeline/0001-messages.sql";
import migration0002 from "../../../migrations/timeline/0002-act-words.sql";
import type * as Timeline from "./timeline.ts";

const timelineMigrations: readonly Migration[] = [
  { aspect: "timeline", version: 1, name: "messages", sql: migration0001 },
  { aspect: "timeline", version: 2, name: "act-words", sql: migration0002 },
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
};

const COLUMNS =
  "seq, at, account_id AS accountId, direction, from_id AS fromId, from_kind AS fromKind, " +
  "to_id AS toId, to_kind AS toKind, text, session";

/** One message for one agent; nothing when it's already there. True when it was new. */
function insertMessage(sql: SqlStorage, m: Timeline.Recorded): boolean {
  return (
    sql
      .exec(
        "INSERT INTO timeline_message (message_id, account_id, direction, other_id, at, from_id, " +
          "from_kind, to_id, to_kind, text, session) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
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
      )
      .toArray().length > 0
  );
}

/**
 * The messages of `accountIds` (the caller bounds them), or of one with `other` alone, older than
 * `before` by (at, seq), newest first.
 */
function selectMessages(
  sql: SqlStorage,
  accountIds: readonly number[],
  other: number | null,
  before: readonly [number, number],
  limit: number,
): MessageRow[] {
  return sql
    .exec<MessageRow>(
      "SELECT " +
        COLUMNS +
        " FROM timeline_message WHERE account_id IN (SELECT value FROM json_each(?))" +
        (other === null ? "" : " AND other_id = ?") +
        " AND (at, seq) < (?, ?) ORDER BY at DESC, seq DESC LIMIT ?",
      JSON.stringify(accountIds),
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
  before: readonly [number, number],
  limit: number,
): ActRow[] {
  return sql
    .exec<ActRow>(
      "SELECT seq, json_extract(entry, '$.at') AS at, json_extract(entry, '$.on.id') AS agentId, " +
        "entry FROM audit_log WHERE json_extract(entry, '$.on.kind') = 'agent' " +
        "AND json_extract(entry, '$.on.id') IN (SELECT value FROM json_each(?)) " +
        "AND (json_extract(entry, '$.at'), seq) < (?, ?) ORDER BY at DESC, seq DESC LIMIT ?",
      JSON.stringify(agentIds),
      ...before,
      limit,
    )
    .toArray();
}

type WordsRow = {
  readonly act: string;
  readonly kind: Timeline.ActWords["kind"];
  readonly text: string | null;
  readonly removedAt: number | null;
  readonly removedBy: number | null;
};

/** Keep what was said with an act done to `agentId`. Kept already: nothing changes, a removal included. */
function insertWords(
  sql: SqlStorage,
  act: string,
  agentId: number,
  kind: Timeline.ActWords["kind"],
  text: string,
): void {
  sql.exec(
    "INSERT INTO act_words (act, agent_id, kind, text) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (act, kind) DO NOTHING",
    act,
    agentId,
    kind,
    text,
  );
}

/** The words of `acts` (a page's, so the caller bounds them): one seek each. */
function selectWords(sql: SqlStorage, acts: readonly string[]): WordsRow[] {
  return sql
    .exec<WordsRow>(
      "SELECT act, kind, text, removed_at AS removedAt, removed_by AS removedBy FROM act_words " +
        "WHERE act IN (SELECT value FROM json_each(?)) ORDER BY act, kind",
      JSON.stringify(acts),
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

export type { ActRow, MessageRow, WordsRow };
export {
  insertMessage,
  insertWords,
  selectActsOf,
  selectWords,
  selectMessages,
  spokeWith,
  timelineMigrations as migrations,
};
