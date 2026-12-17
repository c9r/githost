// The wake aspect's tables (wake, wake_state). Only this module writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/wake/0001-wake.sql";
import migration0002 from "../../../migrations/wake/0002-stall.sql";
import type { Migration } from "@githost/lib/migrate";
import type { MarkSpec } from "../inbox-marks.ts";

const wakeMigrations: readonly Migration[] = [
  { aspect: "wake", version: 1, name: "wake", sql: migration0001 },
  { aspect: "wake", version: 2, name: "stall", sql: migration0002 },
];

/** wake/judge's mark. */
const JUDGE_MARK: MarkSpec = { table: "wake_state", column: "judge_at" };

type WakeRow = {
  readonly tookAt: number | null;
  readonly sentAt: number | null;
  readonly tries: number;
  readonly said: string | null;
  readonly tookPending: number;
  /** When the waiting a said stall named began; null when none is said. */
  readonly stallSince: number | null;
  /** The senders the stall said named (JSON ActorRefs). */
  readonly stallSenders: string;
  /** When the session last went to sleep: a wait counts toward a stall from then at the earliest. */
  readonly awakeFrom: number | null;
};

const COLUMNS =
  "took_at AS tookAt, sent_at AS sentAt, tries, said, took_pending AS tookPending, " +
  "stall_since AS stallSince, stall_senders AS stallSenders, awake_from AS awakeFrom";

function selectWake(sql: SqlStorage): WakeRow | undefined {
  return sql
    .exec<WakeRow>("SELECT " + COLUMNS + " FROM wake WHERE id = 1")
    .toArray()[0];
}

/**
 * The agent is listening (a channel opened): what waits is judged afresh. When a wake was said since
 * it last listened, a "took" is owed (sent by wake/judge). Whether one is.
 */
function listened(sql: SqlStorage, at: number): boolean {
  const said = selectWake(sql)?.sentAt ?? null;
  sql
    .exec(
      "INSERT INTO wake (id, took_at, sent_at, tries, said, took_pending) VALUES (1, ?, NULL, 0, NULL, ?) " +
        "ON CONFLICT (id) DO UPDATE SET took_at = excluded.took_at, sent_at = NULL, tries = 0, said = NULL, " +
        "took_pending = MAX(wake.took_pending, excluded.took_pending) RETURNING id",
      at,
      said === null ? 0 : 1,
    )
    .toArray();
  return said !== null;
}

/** The last channel closed at `at`: the agent listened until then. */
function stoppedListening(sql: SqlStorage, at: number): void {
  sql
    .exec("UPDATE wake SET took_at = ? WHERE id = 1 RETURNING id", at)
    .toArray();
}

/**
 * The session went to sleep: the last listen counts as `quietMs` old, and a wake already said counts
 * for nothing (it was said to a session that has only now gone). A wait counts toward a stall from
 * now, so a stall said goes over (the judge says so) until the next session lets one wait as long.
 */
function slept(sql: SqlStorage, at: number, quietMs: number): void {
  sql
    .exec(
      "UPDATE wake SET took_at = MIN(COALESCE(took_at, ?), ?), sent_at = NULL, tries = 0, said = NULL, " +
        "awake_from = ? WHERE id = 1 RETURNING id",
      at - quietMs,
      at - quietMs,
      at,
    )
    .toArray();
}

/** The owed "took" is being sent (cleared first; set again if the send fails). */
function setTookPending(sql: SqlStorage, pending: boolean): void {
  sql
    .exec(
      "UPDATE wake SET took_pending = ? WHERE id = 1 RETURNING id",
      pending ? 1 : 0,
    )
    .toArray();
}

/** A wake marked said: when, how often, and every cause it has named. */
function sayWake(
  sql: SqlStorage,
  at: number,
  tries: number,
  said: readonly string[],
): void {
  sql
    .exec(
      "UPDATE wake SET sent_at = ?, tries = ?, said = ? WHERE id = 1 RETURNING id",
      at,
      tries,
      JSON.stringify(said),
    )
    .toArray();
}

/** The wake marked said wasn't sent: the mark goes back, unless a listen or a newer wake replaced it. */
function unsayWake(
  sql: SqlStorage,
  at: number,
  before: {
    readonly sentAt: number | null;
    readonly tries: number;
    readonly said: string | null;
  },
): void {
  sql
    .exec(
      "UPDATE wake SET sent_at = ?, tries = ?, said = ? WHERE id = 1 AND sent_at = ? RETURNING id",
      before.sentAt,
      before.tries,
      before.said,
      at,
    )
    .toArray();
}

/**
 * The stall said is now `since` with its senders (null: it's over). Only from `before`, so a send
 * that fails puts back exactly what it replaced. Whether it was.
 */
function sayStall(
  sql: SqlStorage,
  said: { readonly since: number | null; readonly senders: string },
  before: number | null,
): boolean {
  return (
    sql
      .exec(
        "UPDATE wake SET stall_since = ?, stall_senders = ? WHERE id = 1 AND stall_since IS ? RETURNING id",
        said.since,
        said.senders,
        before,
      )
      .toArray().length > 0
  );
}

export type { WakeRow };
export {
  JUDGE_MARK,
  listened,
  sayStall,
  sayWake,
  selectWake as select,
  setTookPending,
  slept,
  stoppedListening,
  unsayWake,
  wakeMigrations as migrations,
};
