// The wake aspect's tables (wake, wake_state). Only this module writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/wake/0001-wake.sql";
import migration0002 from "../../../migrations/wake/0002-asleep.sql";
import type { Migration } from "@githost/lib/migrate";
import type { MarkSpec } from "../inbox-marks.ts";

const wakeMigrations: readonly Migration[] = [
  { aspect: "wake", version: 1, name: "wake", sql: migration0001 },
  { aspect: "wake", version: 2, name: "asleep", sql: migration0002 },
];

/** wake/judge's mark. */
const JUDGE_MARK: MarkSpec = { table: "wake_state", column: "judge_at" };

type WakeRow = {
  /** When the agent first listened (or its session slept): null for an Inbox nobody listened to. */
  readonly tookAt: number | null;
  readonly sentAt: number | null;
  readonly tries: number;
  readonly said: string | null;
  readonly tookPending: number;
  /** 1 from the session's going to sleep until the agent next listens. */
  readonly asleep: number;
};

const COLUMNS =
  "took_at AS tookAt, sent_at AS sentAt, tries, said, took_pending AS tookPending, asleep";

function selectWake(sql: SqlStorage): WakeRow | undefined {
  return sql
    .exec<WakeRow>("SELECT " + COLUMNS + " FROM wake WHERE id = 1")
    .toArray()[0];
}

/**
 * Whether a listen changes anything: an Inbox never listened to, a session that slept, or a wake
 * said since the agent last listened. Otherwise a listen writes nothing (MECHANISMS.md §6: connecting
 * writes nothing; presence is the open socket).
 */
const listenChanges = (row: WakeRow | undefined): boolean =>
  row === undefined ||
  row.tookAt === null ||
  row.asleep !== 0 ||
  row.sentAt !== null;

/**
 * The agent is listening, and that changes something (listenChanges): the Inbox has been listened
 * to, the session is awake, and a wake said since is cleared. When one was, a "took" is owed (sent by
 * wake/judge). Whether one is.
 */
function listened(
  sql: SqlStorage,
  at: number,
  row: WakeRow | undefined,
): boolean {
  const said = row?.sentAt ?? null;
  sql
    .exec(
      "INSERT INTO wake (id, took_at, sent_at, tries, said, took_pending, asleep) VALUES (1, ?, NULL, 0, NULL, ?, 0) " +
        "ON CONFLICT (id) DO UPDATE SET took_at = COALESCE(wake.took_at, excluded.took_at), sent_at = NULL, tries = 0, " +
        "said = NULL, asleep = 0, took_pending = MAX(wake.took_pending, excluded.took_pending) RETURNING id",
      at,
      said === null ? 0 : 1,
    )
    .toArray();
  return said !== null;
}

/**
 * The session went to sleep: what settles is judged at once until the agent listens again. A wake
 * said since the agent last listened (sent_at, which a listen clears) is kept with its tries: a
 * session that wakes and sleeps again without ever taking what waits is woken on the backoff
 * (REWAKE_MS, at most WAKE_TRIES), never again at once. An Inbox nobody listened to stays so.
 */
function slept(sql: SqlStorage): void {
  sql.exec("UPDATE wake SET asleep = 1 WHERE id = 1 RETURNING id").toArray();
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

export type { WakeRow };
export {
  JUDGE_MARK,
  listenChanges,
  listened,
  sayWake,
  selectWake as select,
  setTookPending,
  slept,
  unsayWake,
  wakeMigrations as migrations,
};
