// The Inbox's retention (../inbox-domain.md, "retention/prune"): a thread goes 5 months (152 days)
// after its last update, read or not, as on GitHub, and so does a slot with nothing due and an
// involvement snapshot. A deliver
// arms the mark at the earliest anything it touched could expire; the prune deletes one page of
// threads and one of slots, then re-arms at once when a page was full, else when the oldest left
// expires. Pure SQL, no subrequest, no await.
import type * as Queue from "@githost/lib/queue";
import type * as Ctx from "../inbox-context.ts";
import * as InvolvedSql from "../involved/involved-sql.ts";
import { SUCCESSOR, armMark, takeMark } from "../inbox-marks.ts";
import * as AsksSql from "../asks/asks-sql.ts";
import * as SlotsSql from "../slots/slots-sql.ts";
import * as ThreadsSql from "../threads/threads-sql.ts";
import * as RetentionSql from "./retention-sql.ts";

/** A thread, or a slot with nothing due, is kept this long after its last update. */
const KEEP_MS = 152 * 86_400_000;
/** Rows one prune deletes at most from each table. */
const PRUNE_PAGE = 2_000;
/** The class a deliver arms under. */
const DELIVER_BIT = 1;

interface PruneMessage {
  readonly type: "retention/prune";
  /** The delay class that enqueued it (inbox-marks.ts). */
  readonly bit: number;
}

const pruneMessage = (bit: number): PruneMessage => ({
  type: "retention/prune",
  bit,
});

const prunePolicy: Queue.TypePolicy = {
  kind: "may-be-dropped",
  why:
    "Pruning late costs only storage: the rows it deletes are past retention, which nothing reads. " +
    "It can throw only on a bug; dropped, the next deliver finds the mark unset and arms it again.",
  cost: 0,
};

/** A cause: rows updated at `t` expire at `t + KEEP_MS`. Call inside the cause's transaction. */
function arm(context: Ctx.Context, t: number): void {
  armMark(
    context.sql,
    RetentionSql.PRUNE_MARK,
    t + KEEP_MS,
    DELIVER_BIT,
    pruneMessage(DELIVER_BIT),
  );
}

/**
 * retention/prune: one page each of threads, idle slots and involvement snapshots past KEEP_MS,
 * then the next mark.
 */
function prune(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: PruneMessage,
): Promise<void> {
  const context = access.context;
  const { sql, storage } = context;
  const now = context.ports.now();
  storage.transactionSync(() => {
    const go = takeMark(
      sql,
      RetentionSql.PRUNE_MARK,
      message.bit,
      now,
      message,
    );
    if (go !== "run") return;
    const before = now - KEEP_MS;
    const threads = ThreadsSql.prune(sql, before, PRUNE_PAGE);
    const slots = SlotsSql.prune(sql, before, PRUNE_PAGE);
    if (slots > 0) AsksSql.sweep(sql);
    const involved = InvolvedSql.prune(sql, before, PRUNE_PAGE);
    const full =
      threads === PRUNE_PAGE || slots === PRUNE_PAGE || involved === PRUNE_PAGE;
    const oldest = Math.min(
      ThreadsSql.oldest(sql) ?? Infinity,
      SlotsSql.oldestIdle(sql) ?? Infinity,
      InvolvedSql.oldest(sql) ?? Infinity,
    );
    const next = full ? now : oldest === Infinity ? null : oldest + KEEP_MS;
    if (next !== null)
      armMark(
        sql,
        RetentionSql.PRUNE_MARK,
        next,
        SUCCESSOR,
        pruneMessage(SUCCESSOR),
      );
  });
  return Promise.resolve();
}

export type { PruneMessage };
export { KEEP_MS, PRUNE_PAGE, arm, prune, prunePolicy };
