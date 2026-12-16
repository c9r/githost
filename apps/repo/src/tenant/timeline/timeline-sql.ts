// The timeline aspect's table (migrations/timeline): the messages its agents sent and received. A
// row is added once (by message, agent and direction) and never changes.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/timeline/0001-messages.sql";
import type * as Timeline from "./timeline.ts";

const timelineMigrations: readonly Migration[] = [
  { aspect: "timeline", version: 1, name: "messages", sql: migration0001 },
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

export type { MessageRow };
export {
  insertMessage,
  selectMessages,
  spokeWith,
  timelineMigrations as migrations,
};
