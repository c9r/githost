// The jobs aspect's message: `jobs/untaken`, the deadline on a start no runner takes.
//
// A person's computer that's off, asleep or gone never takes the start githost queued for it, so the
// session sat `starting` with nobody told. Each start, resume or renewal on a computer queues this
// message for DEADLINE_MS later. Then, if no runner has taken the job: while the computer is in touch
// (it reported within IN_TOUCH_MS) the start is only waiting for a place among its running sessions,
// and is looked at again a deadline later; otherwise it fails, as the runner's own answer would, and
// the agent's Account tells whoever made the agent that it couldn't start, and why.
//
// A container's starts have their own deadline (boot-actor.ts), since githost boots it.
//
// Must not be lost: nothing else ends a start nobody takes. The receiver makes no subrequest.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Ctx from "../runner-queue-context.ts";
import * as LinkOps from "../link/link-ops.ts";
import * as JobsOps from "./jobs-ops.ts";
import * as JobsSql from "./jobs-sql.ts";

interface UntakenMessage {
  readonly type: "jobs/untaken";
  readonly job: string;
  /** It was already put off once, for an object that had just started to hear the computer. */
  readonly listened?: true;
}

/** How long a start may wait untaken before it's looked at: a person is watching "starting". */
const DEADLINE_MS = 15 * 60_000;
/** A computer that reported this recently is in touch (githostd reports each minute). */
const IN_TOUCH_MS = 5 * 60_000;

/** In the caller's transaction: a start, resume or renewal was queued on a person's computer. */
function queueDeadline(context: Ctx.Context, job: string, now: number): void {
  if (context.entity.kind === "container") return;
  QueueSql.enqueue<UntakenMessage>(
    context.sql,
    { type: "jobs/untaken", job },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now + DEADLINE_MS },
  );
}

/** Words for when the computer was last in touch, as the agent's maker reads them. */
function lastInTouch(seenAt: number | null): string {
  return seenAt === null
    ? "has never been in touch with githost"
    : "hasn't been in touch with githost since " +
        new Date(seenAt).toISOString().slice(0, 16).replace("T", " ") +
        " UTC";
}

function receiveUntakenMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: UntakenMessage,
): Promise<void> {
  const { context } = access;
  const now = Date.now();
  // In touch: its socket open and heard (link-ops.ts), or a report lately (a githostd without one).
  // Asked before the transaction: a silent socket found here is closed, and its leaving written.
  const online = LinkOps.online(context, now);
  context.storage.transactionSync(() => {
    const job = JobsSql.selectJob(context.sql, message.job);
    if (job === undefined || job.state !== "queued") return;
    const { name, seenAt } = context.entity;
    // Its report is held in memory (sessions-ops.ts noteHeard), so an object that has just started
    // may hold an old time for a computer that's there. It's put off once, long enough for a report,
    // which a started object stores. Once: an object with nothing else to do is gone between alarms,
    // so each of them finds one that has just started.
    const inTouch = online || (seenAt !== null && now - seenAt < IN_TOUCH_MS);
    const listen =
      context.heard === undefined &&
      now - context.startedAt < IN_TOUCH_MS &&
      message.listened === undefined;
    if (inTouch || listen) {
      QueueSql.enqueue<UntakenMessage>(
        context.sql,
        inTouch
          ? { type: "jobs/untaken", job: message.job }
          : { ...message, listened: true },
        {
          priority: Queue.PRIORITY_BACKGROUND,
          scheduled: now + (inTouch ? DEADLINE_MS : IN_TOUCH_MS),
        },
      );
      return;
    }
    JobsOps.failUntaken(
      context,
      job,
      "never started: no runner took it, and " +
        name +
        " " +
        lastInTouch(seenAt),
      now,
    );
  });
  return Promise.resolve();
}

const untakenPolicies: Queue.Policies<UntakenMessage> = {
  "jobs/untaken": {
    kind: "must-not-be-lost",
    why: "A start on a computer that never takes it stays `starting` with nobody told: nothing else ends it.",
    cost: 0,
  },
};

export type { UntakenMessage as Message };
export {
  DEADLINE_MS,
  IN_TOUCH_MS,
  untakenPolicies as policies,
  queueDeadline,
  receiveUntakenMessage as receive,
};
