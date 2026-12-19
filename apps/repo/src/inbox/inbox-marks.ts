// Marks, not queue reads (../inbox-domain.md, "The actor queue"): each aspect with queued work keeps
// one row, when its message is next due and which delay classes have a message pending (a bitmask).
// A cause arms the mark and enqueues in the same transaction only when the mark moves earlier and no
// message of its class is pending, so at most one message per class waits. A pending one due later than
// the mark is brought forward: a successor's delay varies (a lease's end, a minute's board), so
// "pending" alone doesn't mean it comes in time. The handler takes the
// mark first, in a transaction with no await: it clears its class bit, and runs only when the mark
// is due (clearing it), so a later cause re-arms whatever the handler leaves.
//
// Each aspect passes its own MarkSpec, a constant naming its own table: the aspect stays its row's
// single writer, and this module only holds the rule they share.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as QueueSql from "@githost/lib/queue-sql";
import { PRIORITY_FOREGROUND, type Message } from "@githost/lib/queue";

/** An aspect's mark: its table (one row, id 1) and its due column. Constants, never input. */
interface MarkSpec {
  readonly table:
    | "slots_state"
    | "wake_state"
    | "push_state"
    | "retention_state"
    | "timeline_state"
    | "mentions_state";
  readonly column:
    | "settle_at"
    | "judge_at"
    | "drain_at"
    | "prune_at"
    | "send_at";
}

/** The class a handler's own successor runs under (its backoff, or the next window). */
const SUCCESSOR = 8;

type MarkRow = {
  readonly dueAt: number | null;
  readonly pending: number;
};

function selectMark(sql: SqlStorage, spec: MarkSpec): MarkRow {
  sql
    .exec(
      "INSERT INTO " +
        spec.table +
        " (id, " +
        spec.column +
        ", pending) VALUES (1, NULL, 0) ON CONFLICT (id) DO NOTHING RETURNING id",
    )
    .toArray();
  return sql
    .exec<MarkRow>(
      "SELECT " +
        spec.column +
        " AS dueAt, pending FROM " +
        spec.table +
        " WHERE id = 1",
    )
    .one();
}

function writeMark(
  sql: SqlStorage,
  spec: MarkSpec,
  dueAt: number | null,
  pending: number,
): void {
  sql
    .exec(
      "UPDATE " +
        spec.table +
        " SET " +
        spec.column +
        " = ?, pending = ? WHERE id = 1 RETURNING id",
      dueAt,
      pending,
    )
    .toArray();
}

/**
 * A cause: the aspect has work due at `due`. Moves the mark earlier, and enqueues `message` (of
 * class `bit`), or brings forward the one of that class already pending. Call inside the cause's
 * transaction.
 */
function armMark(
  sql: SqlStorage,
  spec: MarkSpec,
  due: number,
  bit: number,
  message: Message,
): void {
  const row = selectMark(sql, spec);
  if (row.dueAt !== null && row.dueAt <= due) return;
  writeMark(sql, spec, due, row.pending | bit);
  QueueSql.ensure(sql, message, {
    priority: PRIORITY_FOREGROUND,
    scheduled: due,
  });
}

/**
 * A handler's first step, in a transaction before any await. Clears its class bit; when the mark
 * is unset the work was done (`idle`); when it's set but not yet due, this message waits for it
 * (re-enqueued at the mark under its own class, so none is lost: `waiting`); when it's due, the
 * mark is cleared and the handler runs (`run`).
 */
function takeMark(
  sql: SqlStorage,
  spec: MarkSpec,
  bit: number,
  now: number,
  message: Message,
): "run" | "idle" | "waiting" {
  const row = selectMark(sql, spec);
  const pending = row.pending & ~bit;
  if (row.dueAt === null) {
    writeMark(sql, spec, null, pending);
    return "idle";
  }
  if (row.dueAt > now) {
    QueueSql.enqueue(sql, message, {
      priority: PRIORITY_FOREGROUND,
      scheduled: row.dueAt,
    });
    writeMark(sql, spec, row.dueAt, pending | bit);
    return "waiting";
  }
  writeMark(sql, spec, null, pending);
  return "run";
}

/** When the mark is due; null when nothing is armed. Reads its row, writes nothing. */
function markDue(sql: SqlStorage, spec: MarkSpec): number | null {
  const [row] = sql
    .exec<{ dueAt: number | null }>(
      "SELECT " +
        spec.column +
        " AS dueAt FROM " +
        spec.table +
        " WHERE id = 1",
    )
    .toArray();
  return row?.dueAt ?? null;
}

export type { MarkSpec };
export { SUCCESSOR, armMark, markDue, takeMark };
