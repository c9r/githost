// refs/expire-kept: forget kept tips past the restore window, a page at a time, and schedule the next
// pass when the oldest left expires. Only refs' own SQL in one transaction, so nothing here can throw
// short of a broken database; the kept_expiry mark is cleared with the last kept tip, and the next
// kept tip arms it again (RefsSql.apply).
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import * as ReclaimOps from "../packs/reclaim-ops.ts";
import * as RefsSql from "./refs-sql.ts";

interface RefsExpireKeptMessage {
  readonly type: "refs/expire-kept";
}

type RefsMessage = RefsExpireKeptMessage;

/** refs/expire-kept, the aspect's one message: no switch until there's a second. */
function receiveRefsMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  _message: RefsMessage,
): Promise<void> {
  const { context } = access;
  const now = Date.now();
  context.storage.transactionSync(() => {
    const armed = RefsSql.selectKeptExpiryDue(context.sql);
    if (armed === undefined) return;
    if (armed > now) {
      // Brought forward for an ask that another pass has answered: the next is still owed at its time.
      QueueSql.ensure(
        context.sql,
        { type: "refs/expire-kept" },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: armed },
      );
      return;
    }
    const { due, expired, asked } = RefsSql.expireKept(context.sql, now);
    // What only the expired tips reached is unreachable now: reclaim's scan is due, a day after the
    // last at most, or now when an administrator asked. Its own mark, which a scan in flight
    // doesn't clear (reclaim clears it as a job starts), so the purge isn't held a day (main's /89).
    if (expired > 0)
      if (asked) ReclaimOps.askReclaim(context.sql, now);
      else ReclaimOps.noteReclaim(context.sql, now);
    if (due !== null)
      QueueSql.ensure(
        context.sql,
        { type: "refs/expire-kept" },
        {
          // The rest of what was asked for goes on ahead of background work, as this pass did.
          priority:
            asked && due <= now
              ? Queue.PRIORITY_FOREGROUND
              : Queue.PRIORITY_BACKGROUND,
          scheduled: due,
        },
      );
  });
  return Promise.resolve();
}

const refsPolicies: Queue.Policies<RefsMessage> = {
  "refs/expire-kept": {
    kind: "must-not-be-lost",
    why: "It is the only pass that forgets kept tips: lost, the kept_expiry mark stays set, nothing arms another, and every tip kept from then on is kept (and its objects held from reclaim) forever.",
    cost: 0,
  },
};

export type {
  RefsMessage as Message,
  RefsExpireKeptMessage as ExpireKeptMessage,
};
export { receiveRefsMessage as receive, refsPolicies as policies };
