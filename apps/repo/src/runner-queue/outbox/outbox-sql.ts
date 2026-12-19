// The outbox aspect's tables: session moves on their way to each agent's Account, and the send's
// mark. Only this module writes them.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0001 from "../../../migrations/runner-queue/outbox/0001-outbox.sql";
import migration0002 from "../../../migrations/runner-queue/outbox/0002-until.sql";
import migration0003 from "../../../migrations/runner-queue/outbox/0003-remote-control.sql";
import migration0004 from "../../../migrations/runner-queue/outbox/0004-incident.sql";
import { ranOnOf, type RanOn } from "@githost/lib/agent-model";
import causes0001 from "../../../migrations/runner-queue/causes/0001-failed-causes.sql";
import cut0001 from "../../../migrations/runner-queue/outbox-cut/0001-cut.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as RunnerQueue from "../runner-queue.ts";
import { readKept } from "../stored.ts";

const outboxMigrations: readonly Migration[] = [
  { aspect: "outbox", version: 1, name: "outbox", sql: migration0001 },
  { aspect: "outbox", version: 2, name: "until", sql: migration0002 },
  {
    aspect: "outbox",
    version: 3,
    name: "remote-control",
    sql: migration0003,
  },
  { aspect: "outbox", version: 4, name: "incident", sql: migration0004 },
];

/**
 * Failed turns' stored words made causes, here and in the sessions aspect's table: an aspect of its
 * own, after both, so it runs on every object whatever numbers theirs already hold. Append only.
 */
const causesMigrations: readonly Migration[] = [
  {
    aspect: "queue-causes",
    version: 1,
    name: "failed-causes",
    sql: causes0001,
  },
];

/** The outbox's `cut`, in an aspect of its own. */
const cutMigrations: readonly Migration[] = [
  { aspect: "outbox-cut", version: 1, name: "cut", sql: cut0001 },
];

/** A move as the outbox holds it, before the runner's id is added on the way out. */
interface OutboxMove {
  readonly seq: number;
  readonly session: string;
  readonly agentId: number;
  readonly state: RunnerQueue.SessionState;
  readonly why: string | null;
  readonly nativeId: string | null;
  readonly workdir: string | null;
  readonly kept: readonly RunnerQueue.KeptWork[] | null;
  /** Asleep on its owner's Claude limit until then (ms); null otherwise. */
  readonly until: number | null;
  /** Its Remote Control link as of the move; null without one. */
  readonly remoteControlUrl: string | null;
  /** What its newest answer really ran on as of the move; null until a turn said. */
  readonly ran: RanOn | null;
  /** The cause it shares with other moves (`runner:<id>:<report>`); null for its own. */
  readonly incident: string | null;
  /** Asleep because its machine stopped under its turn, and how; absent or null for any other move. */
  readonly cut?: string | null | undefined;
}

type OutboxRow = {
  readonly seq: number;
  readonly session: string;
  readonly agentId: number;
  readonly state: RunnerQueue.SessionState;
  readonly why: string | null;
  readonly nativeId: string | null;
  readonly workdir: string | null;
  readonly kept: string | null;
  readonly until: number | null;
  /** Its Remote Control link as of the move; null without one. */
  readonly remoteControlUrl: string | null;
  readonly ran: string | null;
  readonly incident: string | null;
  readonly cut: string | null;
};

const COLUMNS =
  "seq, session, agent_id AS agentId, state, why, native_id AS nativeId, workdir, kept, until, " +
  "remote_control_url AS remoteControlUrl, ran, incident, cut";

function insertMove(sql: SqlStorage, move: Omit<OutboxMove, "seq">): number {
  return sql
    .exec<{ readonly seq: number }>(
      "INSERT INTO outbox (session, agent_id, state, why, native_id, workdir, kept, until, remote_control_url, ran, incident, cut) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
      move.session,
      move.agentId,
      move.state,
      move.why,
      move.nativeId,
      move.workdir,
      move.kept !== null && move.kept.length > 0
        ? JSON.stringify(move.kept)
        : null,
      move.until,
      move.remoteControlUrl,
      move.ran === null ? null : JSON.stringify(move.ran),
      move.incident,
      move.cut ?? null,
    )
    .one().seq;
}

/** The oldest moves not yet sent, at most `limit`. */
function selectUnsent(sql: SqlStorage, limit: number): OutboxMove[] {
  return sql
    .exec<OutboxRow>(
      "SELECT " + COLUMNS + " FROM outbox ORDER BY seq LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => ({
      ...r,
      kept: r.kept === null ? null : readKept(r.kept),
      ran: r.ran === null ? null : (ranOnOf(JSON.parse(r.ran)) ?? null),
    }));
}

/** The sent moves go, through `seq`. */
function deleteThrough(sql: SqlStorage, seq: number): number {
  return sql
    .exec<{ readonly seq: number }>(
      "DELETE FROM outbox WHERE seq <= ? RETURNING seq",
      seq,
    )
    .toArray().length;
}

type StateRow = {
  readonly sendQueued: number;
  readonly failures: number;
  readonly lastError: string | null;
};

const STATE_COLUMNS =
  "send_queued AS sendQueued, failures, last_error AS lastError";

function selectState(sql: SqlStorage): StateRow {
  return (
    sql
      .exec<StateRow>(
        "SELECT " + STATE_COLUMNS + " FROM outbox_state WHERE k = 1",
      )
      .toArray()[0] ?? {
      sendQueued: 0,
      failures: 0,
      lastError: null,
    }
  );
}

/** Set the send's mark; whether it was unset (so the caller queues the one message). */
function markSend(sql: SqlStorage): boolean {
  const before = selectState(sql).sendQueued;
  sql
    .exec<StateRow>(
      "INSERT INTO outbox_state (k, send_queued) VALUES (1, 1) " +
        "ON CONFLICT (k) DO UPDATE SET send_queued = 1 RETURNING " +
        STATE_COLUMNS,
    )
    .toArray();
  return before === 0;
}

function clearSend(sql: SqlStorage): void {
  sql
    .exec<StateRow>(
      "INSERT INTO outbox_state (k, send_queued) VALUES (1, 0) " +
        "ON CONFLICT (k) DO UPDATE SET send_queued = 0 RETURNING " +
        STATE_COLUMNS,
    )
    .toArray();
}

/** A send failed: counted, with why. The count is the backoff's. */
function recordFailure(sql: SqlStorage, error: string): number {
  return sql
    .exec<StateRow>(
      "INSERT INTO outbox_state (k, send_queued, failures, last_error) VALUES (1, 0, 1, ?) " +
        "ON CONFLICT (k) DO UPDATE SET failures = failures + 1, last_error = excluded.last_error " +
        "RETURNING " +
        STATE_COLUMNS,
      error,
    )
    .one().failures;
}

function recordSuccess(sql: SqlStorage): void {
  sql
    .exec<StateRow>(
      "UPDATE outbox_state SET failures = 0, last_error = NULL WHERE k = 1 RETURNING " +
        STATE_COLUMNS,
    )
    .toArray();
}

export type { OutboxMove as Move };
export {
  causesMigrations,
  cutMigrations,
  outboxMigrations as migrations,
  clearSend,
  deleteThrough,
  insertMove,
  markSend,
  recordFailure,
  recordSuccess,
  selectState,
  selectUnsent,
};
