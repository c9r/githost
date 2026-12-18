// The replication aspect's tables (migrations/replication): the fan-out's cursor, and the destinations
// behind with what they haven't taken. A destination that answers has no row here. Every statement
// is by key or a seq range bounded by MAX_DELIVER_EVENTS, and every write is called inside the
// caller's transaction.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import migration0001 from "../../migrations/replication/0001-replication.sql";
import type { Migration } from "@githost/lib/migrate";
import migration0002 from "../../migrations/replication/0002-inbox.sql";
import migration0003 from "../../migrations/replication/0003-fanout.sql";
import {
  MAX_DELIVER_BYTES,
  MAX_DELIVER_EVENTS,
  type DestKind,
} from "./replication.ts";

const replicationMigrations: readonly Migration[] = [
  {
    aspect: "replication",
    version: 1,
    name: "replication",
    sql: migration0001,
  },
  {
    aspect: "replication",
    version: 2,
    name: "inbox",
    sql: migration0002,
  },
  {
    aspect: "replication",
    version: 3,
    name: "fanout",
    sql: migration0003,
  },
  {
    // What 0003 carried over from the old outbox is held for destinations behind: each gets its
    // retry, as a send that failed would have (replication-ops.ts holdBehind). The queue's tables
    // are migrated first (repo-domain.ts MIGRATIONS). One ensure per destination behind, which the
    // old outbox bounded: its rows were pruned on ack.
    aspect: "replication",
    version: 4,
    name: "resume-behind",
    run: (storage: DurableObjectStorage) => {
      const sql = storage.sql;
      // The old outbox's own deliveries: nothing receives them now, and a type without a receiver
      // holds its lane with backoff (queue-ops.ts), which is the fan-out's and the retries' too.
      sql.exec("DELETE FROM actor_queue WHERE type = 'replication/deliver'");
      for (const { dest } of sql
        .exec<{ dest: string }>("SELECT dest FROM stream_behind")
        .toArray())
        QueueSql.ensure(
          sql,
          { type: "replication/retry", dest },
          { priority: Queue.PRIORITY_BACKGROUND },
        );
    },
  },
];

/** The last log seq the fan-out has sent or held for every destination; 0 before the first. */
function selectFanoutDone(sql: SqlStorage): number {
  return (
    sql
      .exec<{ readonly done: number }>(
        "SELECT done FROM stream_fanout WHERE id = 1",
      )
      .toArray()[0]?.done ?? 0
  );
}

/** The fan-out has gone through item seq `done` (forward only). */
function setFanoutDone(sql: SqlStorage, done: number): void {
  sql.exec(
    "INSERT INTO stream_fanout (id, done) VALUES (1, ?1) " +
      "ON CONFLICT (id) DO UPDATE SET done = ?1 WHERE done < ?1",
    done,
  );
}

/** A destination behind: what it is, and the failures in a row. */
type BehindRow = {
  readonly dest: string;
  readonly kind: DestKind;
  readonly id: number;
  readonly attempt: number;
};

function selectBehind(sql: SqlStorage, dest: string): BehindRow | undefined {
  return sql
    .exec<BehindRow>(
      "SELECT dest, kind, target_id AS id, attempt FROM stream_behind WHERE dest = ?",
      dest,
    )
    .toArray()[0];
}

/** Which of `dests` are behind: one read of the key per destination. */
function selectBehindOf(
  sql: SqlStorage,
  dests: readonly string[],
): ReadonlySet<string> {
  if (dests.length === 0) return new Set();
  return new Set(
    sql
      .exec<{ readonly dest: string }>(
        "SELECT dest FROM stream_behind WHERE dest IN (SELECT value FROM json_each(?))",
        JSON.stringify(dests),
      )
      .toArray()
      .map((r) => r.dest),
  );
}

/** `dest` is behind (one more failure in a row); its attempt count after. */
function markBehind(
  sql: SqlStorage,
  dest: string,
  kind: DestKind,
  id: number,
): number {
  return sql
    .exec<{ readonly attempt: number }>(
      "INSERT INTO stream_behind (dest, kind, target_id, attempt) VALUES (?, ?, ?, 0) " +
        "ON CONFLICT (dest) DO UPDATE SET attempt = attempt + 1 RETURNING attempt",
      dest,
      kind,
      id,
    )
    .one().attempt;
}

/** An item held for a destination behind, as sent: its stream seq, epoch and JSON. */
interface HeldItem {
  readonly seq: number;
  readonly epoch: number;
  readonly item: string;
}

/** Hold `items` for `dest`, in the caller's transaction. A seq held already is kept as it was. */
function hold(sql: SqlStorage, dest: string, items: readonly HeldItem[]): void {
  for (const i of items)
    sql.exec(
      "INSERT INTO stream_held (dest, seq, epoch, item) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
      dest,
      i.seq,
      i.epoch,
      i.item,
    );
}

/**
 * What `dest` holds, oldest first, of one epoch (the oldest's): at most MAX_DELIVER_EVENTS, and
 * about MAX_DELIVER_BYTES.
 */
function selectHeld(sql: SqlStorage, dest: string): HeldItem[] {
  const out: HeldItem[] = [];
  let bytes = 0;
  for (const row of sql
    .exec<{ seq: number; epoch: number; item: string }>(
      "SELECT seq, epoch, item FROM stream_held WHERE dest = ? ORDER BY seq LIMIT ?",
      dest,
      MAX_DELIVER_EVENTS,
    )
    .toArray()) {
    if (out.length > 0 && row.epoch !== out[0]?.epoch) break;
    bytes += row.item.length;
    if (out.length > 0 && bytes > MAX_DELIVER_BYTES) break;
    out.push(row);
  }
  return out;
}

/**
 * `dest` took everything through `seq`: those rows go, and if nothing is left it's no longer behind.
 * Whether it caught up.
 */
function tookThrough(sql: SqlStorage, dest: string, seq: number): boolean {
  sql.exec("DELETE FROM stream_held WHERE dest = ? AND seq <= ?", dest, seq);
  const left = sql
    .exec<{ readonly n: number }>(
      "SELECT EXISTS (SELECT 1 FROM stream_held WHERE dest = ?) AS n",
      dest,
    )
    .one().n;
  if (left !== 0) {
    sql.exec(
      "UPDATE stream_behind SET attempt = 0 WHERE dest = ? AND attempt != 0",
      dest,
    );
    return false;
  }
  sql.exec("DELETE FROM stream_behind WHERE dest = ?", dest);
  return true;
}

/** The destination is gone (404 for long, 410): what it held goes, never retried. */
function dropDest(sql: SqlStorage, dest: string): void {
  sql.exec("DELETE FROM stream_held WHERE dest = ?", dest);
  sql.exec("DELETE FROM stream_behind WHERE dest = ?", dest);
}

/** Whether no destination is behind (the delete saga's drain, with the fan-out's own cursor). */
function noneBehind(sql: SqlStorage): boolean {
  return (
    sql
      .exec<{ readonly n: number }>(
        "SELECT EXISTS (SELECT 1 FROM stream_behind) AS n",
      )
      .one().n === 0
  );
}

export type { BehindRow, HeldItem };
export {
  replicationMigrations as migrations,
  dropDest,
  hold,
  markBehind,
  noneBehind,
  selectBehind,
  selectBehindOf,
  selectFanoutDone,
  selectHeld,
  setFanoutDone,
  tookThrough,
};
