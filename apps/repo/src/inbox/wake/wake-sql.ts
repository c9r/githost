// The wake aspect's tables (wake, wake_state). Only this module writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/wake/0001-wake.sql";
import gone0001 from "../../../migrations/wake-gone/0001-gone.sql";
import type { Migration } from "@githost/lib/migrate";
import type { MarkSpec } from "../inbox-marks.ts";

const wakeMigrations: readonly Migration[] = [
  { aspect: "wake", version: 1, name: "wake", sql: migration0001 },
  // A column of wake: an aspect of its own, after the table it adds to.
  { aspect: "wake-gone", version: 1, name: "gone", sql: gone0001 },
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
  /**
   * Null: nothing said since the agent last listened. 0: its runner said its session slept. Later: when
   * auth was told nothing listens any more (wake-ops.ts "gone"). Either way, it's judged at once.
   */
  readonly goneAt: number | null;
};

const COLUMNS =
  "took_at AS tookAt, sent_at AS sentAt, tries, said, took_pending AS tookPending, gone_at AS goneAt";

function selectWake(sql: SqlStorage): WakeRow | undefined {
  return sql
    .exec<WakeRow>("SELECT " + COLUMNS + " FROM wake WHERE id = 1")
    .toArray()[0];
}

/**
 * Whether a listen changes anything: an Inbox never listened to, a session that slept or was told
 * gone, or a wake said since the agent last listened. Otherwise a listen writes nothing (MECHANISMS.md
 * §6: connecting writes nothing; presence is the open socket).
 */
const listenChanges = (row: WakeRow | undefined): boolean =>
  row === undefined ||
  row.tookAt === null ||
  row.goneAt !== null ||
  row.sentAt !== null;

/**
 * The agent is listening, and that changes something (listenChanges): the Inbox has been listened
 * to, the session is awake, and a wake or a gone said since is cleared. When one was, a "took" is owed
 * (sent by wake/judge). Whether one is.
 */
function listened(
  sql: SqlStorage,
  at: number,
  row: WakeRow | undefined,
): boolean {
  const owed =
    row !== undefined && (row.sentAt !== null || (row.goneAt ?? 0) > 0);
  sql
    .exec(
      "INSERT INTO wake (id, took_at, sent_at, tries, said, took_pending, gone_at) VALUES (1, ?, NULL, 0, NULL, ?, NULL) " +
        "ON CONFLICT (id) DO UPDATE SET took_at = COALESCE(wake.took_at, excluded.took_at), sent_at = NULL, tries = 0, " +
        "said = NULL, gone_at = NULL, took_pending = MAX(wake.took_pending, excluded.took_pending) RETURNING id",
      at,
      owed ? 1 : 0,
    )
    .toArray();
  return owed;
}

/**
 * The session went to sleep: what settles is judged at once until the agent listens again, and auth,
 * which said so, isn't told it's gone (gone_at 0). A wake said since the agent last listened (sent_at,
 * which a listen clears) is kept with its tries: a session that wakes and sleeps again without ever
 * taking what waits is woken on the backoff (REWAKE_MS, at most WAKE_TRIES), never again at once.
 * A session put to sleep before it ever listened (its first take failed, say) took nothing: its row
 * is made, so what already waits wakes it, on the same backoff.
 */
function slept(sql: SqlStorage): void {
  sql
    .exec(
      "INSERT INTO wake (id, took_at, sent_at, tries, said, took_pending, gone_at) VALUES (1, 0, NULL, 0, NULL, 0, 0) " +
        "ON CONFLICT (id) DO UPDATE SET gone_at = 0 RETURNING id",
    )
    .toArray();
}

/** auth is being told, at `at`, that nothing listens any more (marked first). */
function setGone(sql: SqlStorage, at: number): void {
  sql
    .exec("UPDATE wake SET gone_at = ? WHERE id = 1 RETURNING id", at)
    .toArray();
}

/** The gone marked told at `at` wasn't sent: unmarked, unless a listen since cleared it. */
function unsayGone(sql: SqlStorage, at: number): void {
  sql
    .exec(
      "UPDATE wake SET gone_at = NULL WHERE id = 1 AND gone_at = ? RETURNING id",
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

export type { WakeRow };
export {
  JUDGE_MARK,
  listenChanges,
  listened,
  sayWake,
  selectWake as select,
  setGone,
  setTookPending,
  slept,
  unsayGone,
  unsayWake,
  wakeMigrations as migrations,
};
