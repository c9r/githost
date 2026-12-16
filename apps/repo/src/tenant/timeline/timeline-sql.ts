// The timeline aspect's table (migrations/timeline): the messages its agents sent and received. A
// row is added once (by message, agent and direction) and never changes.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/timeline/0001-messages.sql";
import migration0002 from "../../../migrations/timeline/0002-acts.sql";
import type * as Timeline from "./timeline.ts";

const timelineMigrations: readonly Migration[] = [
  { aspect: "timeline", version: 1, name: "messages", sql: migration0001 },
  { aspect: "timeline", version: 2, name: "acts", sql: migration0002 },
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

type ActRow = {
  readonly seq: number;
  readonly actId: string;
  readonly accountId: number;
  readonly at: number;
  readonly what: string;
  readonly byJson: string | null;
  readonly session: string | null;
  readonly words: string | null;
  readonly amount: number | null;
  readonly cause: string | null;
  readonly creatorsJson: string | null;
};

/** One act, once: true when it was new. */
function insertAct(sql: SqlStorage, a: Timeline.ActIn): boolean {
  return (
    sql
      .exec(
        "INSERT INTO timeline_act (act_id, account_id, at, what, by_json, session, words, amount, " +
          "cause, creators_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (act_id) DO NOTHING " +
          "RETURNING seq",
        a.id,
        a.agentId,
        a.at,
        a.what,
        a.by === null ? null : JSON.stringify(a.by),
        a.session,
        a.words,
        a.amount,
        a.cause,
        a.creators === null ? null : JSON.stringify(a.creators),
      )
      .toArray().length > 0
  );
}

/** The acts on `accountIds` (the caller bounds them) older than `before` by (at, seq), newest first. */
function selectActs(
  sql: SqlStorage,
  accountIds: readonly number[],
  before: readonly [number, number],
  limit: number,
): ActRow[] {
  return sql
    .exec<ActRow>(
      "SELECT seq, act_id AS actId, account_id AS accountId, at, what, by_json AS byJson, session, " +
        "words, amount, cause, creators_json AS creatorsJson FROM timeline_act " +
        "WHERE account_id IN (SELECT value FROM json_each(?)) AND (at, seq) < (?, ?) " +
        "ORDER BY at DESC, seq DESC LIMIT ?",
      JSON.stringify(accountIds),
      ...before,
      limit,
    )
    .toArray();
}

export type { ActRow, MessageRow };
export {
  insertAct,
  insertMessage,
  selectActs,
  selectMessages,
  spokeWith,
  timelineMigrations as migrations,
};
