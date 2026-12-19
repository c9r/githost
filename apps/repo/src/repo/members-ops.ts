// A collaborator's change (members.ts) as an event of the repository's: `members.added`, `.edited` or
// `.removed`, for its webhooks (GitHub's `member`) and its hooks. Who collaborates here is for those
// with a role here (reach-ops.ts people), so the event goes to no feed (replication-translate.ts).
import * as Acts from "../acts/acts.ts";
import * as EventsSql from "../events/events-sql.ts";
import * as RecordEvent from "../events/record.ts";
import type * as Members from "./members.ts";
import type * as Repo from "./repo.ts";

/** The newest events looked through for one already recorded: the Tenant tells again a call that failed. */
const AGAIN = 100;

/**
 * Record `change`, once: the Tenant's message runs again when its answer was lost. One that comes
 * after AGAIN other events is told twice, as a webhook may be.
 */
function changed(
  context: Repo.Context,
  change: Members.Change,
  now: Repo.Millis,
): void {
  const id = String(change.accountId);
  context.storage.transactionSync(() => {
    const newest = EventsSql.lastSeq(context.sql);
    if (
      EventsSql.selectAfter(context.sql, newest - AGAIN, AGAIN).some(
        (e) =>
          e.subject.kind === "member" &&
          e.subject.id === id &&
          e.payload["changedAt"] === change.at,
      )
    )
      return;
    RecordEvent.event(
      context,
      {
        type:
          change.from === null
            ? "members.added"
            : change.to === null
              ? "members.removed"
              : "members.edited",
        actor: change.by,
        subject: { kind: "member", id },
        payload: { from: change.from, to: change.to, changedAt: change.at },
      },
      now,
      // Their standing here isn't the Tenant's to vouch for, so what hooks do with it is a stranger's.
      { act: Acts.NOBODY },
    );
  });
}

export { changed };
