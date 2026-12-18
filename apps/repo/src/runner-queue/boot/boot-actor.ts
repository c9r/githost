// The boot aspect's message: `boot/ask`, which asks the engine to have a `container` runner's
// container up while a job waits for it (program projects/runner/notebooks/hosted.md).
//
// One ask isn't enough, because nothing here can see the container: it may have been exiting when it
// was asked for, or die before it takes the job. So while a job waits the message queues its
// successor, later each time, and a lease that lapses brings it back. The runner asking for work
// settles it (the take route). When nobody has asked for GIVE_UP_MS, or the engine says it never can,
// the waiting jobs fail with the reason, and it reaches the session as any runner's answer does: a
// start nobody can serve says so.
//
// Must not be lost: a job nobody boots for waits forever. So the receiver never lets a throw out (the
// port answers, never throws), and it clears its mark first, so a job queued during its await queues
// the next ask.
//
// Interleaving
// - await ports.askPlace (placed): requests run meanwhile; a container that asked for work since has
//   its place all the same, which it renews at its next report.
// - await ports.admitMinutes, on a wait's first ask: requests run meanwhile; a refusal fails what
//   waits then, which is what it would have started.
// - await ports.boot: requests run meanwhile; the container may take the job, or another may be
//   queued. After it, what waits is read afresh.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as JobsOps from "../jobs/jobs-ops.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import * as MachineOps from "../machine-ops.ts";
import type * as Ctx from "../runner-queue-context.ts";
import * as BootSql from "./boot-sql.ts";

interface BootAskMessage {
  readonly type: "boot/ask";
}

type BootMessage = BootAskMessage;

/** What a first ask is followed by, doubling to ASK_MAX_MS. */
const ASK_FIRST_MS = 5_000;
const ASK_MAX_MS = 60_000;
/**
 * How long a job waits with nobody asking for work before it fails. It has to outlast a cold start
 * and putting an agent's saved folder back, neither measured yet, and a person is watching
 * "starting" meanwhile.
 */
const GIVE_UP_MS = 10 * 60_000;

const NEVER_ASKED =
  "its container started but didn't ask for its work within 10 minutes";

/** Queue an ask unless one is queued already (the mark), in the caller's transaction. */
function queueAsk(context: Ctx.Context, at: number): void {
  if (context.entity.kind !== "container") return;
  if (BootSql.markAsk(context.sql))
    QueueSql.enqueue<BootMessage>(
      context.sql,
      { type: "boot/ask" },
      { priority: Queue.PRIORITY_FOREGROUND, scheduled: at },
    );
  // One waiting for later (a lease's end, a backoff) comes forward: there's a job now.
  else QueueSql.advance<BootMessage>(context.sql, { type: "boot/ask" }, at);
}

/**
 * The waiting jobs fail, and the wait is over; what's still open gets an ask of its own. Its machine
 * failed to start, which its codespace says (1 send).
 */
async function giveUp(
  context: Ctx.Context,
  why: string,
  nothingRuns: boolean,
  now: number,
): Promise<void> {
  console.error(
    JSON.stringify({
      event: "runner-queue/boot-failed",
      runner: context.entity.runnerId,
      why,
    }),
  );
  context.storage.transactionSync(() => {
    JobsOps.failWaiting(
      context,
      "githost couldn't run it: " + why,
      nothingRuns,
      now,
    );
    BootSql.settle(context.sql);
    if (JobsSql.countOpen(context.sql) > 0) queueAsk(context, now);
  });
  await MachineOps.noteGone(context, true, now);
}

async function receiveAsk(context: Ctx.Context): Promise<void> {
  const { sql, storage } = context;
  const now = Date.now();
  const { agentId, ownerId, runnerId, revokedAt, size, image } = context.entity;
  const asked = storage.transactionSync((): BootSql.Row | undefined => {
    BootSql.clearAsk(sql);
    if (agentId === null || revokedAt !== null) return undefined;
    if (JobsSql.countQueued(sql, now) > 0) return BootSql.countAsk(sql, now);
    // None to take: the container holds what's open, and is asked for again if its lease lapses.
    BootSql.settle(sql);
    const lapses = JobsSql.selectNextLapse(sql);
    if (lapses !== undefined) queueAsk(context, lapses);
    return undefined;
  });
  if (asked === undefined || agentId === null) return;
  if (asked.since !== null && now - asked.since >= GIVE_UP_MS) {
    await giveUp(context, asked.lastError ?? NEVER_ASKED, false, now);
    return;
  }
  // What would start a session needs its owner's minutes, asked once a wait (its first ask), and a
  // place among its owner's agents running at once. A stop or a retire is never held up for either.
  const starts = JobsSql.countQueuedEnds(sql, now) === 0;
  if (starts && asked.asks === 1) {
    const refused = await context.ports.admitMinutes(ownerId);
    if (refused !== null) {
      await giveUp(context, refused, true, Date.now());
      return;
    }
  }
  if (starts && !(await placed(context, runnerId, ownerId))) return;
  const answer = await context.ports.boot({
    runnerId,
    ownerId,
    agentId,
    ...(size === null ? {} : { size }),
    ...(image === null ? {} : { image }),
  });
  const after = Date.now();
  if (answer.kind === "refused") {
    // The engine refuses only what isn't running (container-life.ts boot).
    await giveUp(context, answer.error, true, after);
    return;
  }
  if (answer.kind === "up") await MachineOps.noteAsked(context, after);
  storage.transactionSync(() => {
    if (JobsSql.countOpen(sql) === 0) return;
    BootSql.recordAnswer(sql, answer.error);
    const wait = Math.min(ASK_MAX_MS, ASK_FIRST_MS * 2 ** (asked.asks - 1));
    queueAsk(context, after + wait);
  });
}

/** How long before its place runs out a container's report renews it. */
const RENEW_MS = 10 * 60_000;

/**
 * Whether the container has a place among its owner's agents running at once, or has just been
 * given one. Without, the wait is for a place: it's never given up on, and asks again each
 * ASK_MAX_MS, saying what it waits for. No answer from the Tenant is waited out the same way: every
 * agent of the payer's would boot past the cap for as long as it didn't answer.
 */
async function placed(
  context: Ctx.Context,
  runnerId: string,
  ownerId: number,
): Promise<boolean> {
  const { sql, storage } = context;
  const until = BootSql.selectPlaceUntil(sql);
  if (until !== null && until > Date.now()) return true;
  const answer = await context.ports.askPlace(ownerId, runnerId, {
    holds: false,
    wants: true,
  });
  const after = Date.now();
  if (answer?.granted.includes(runnerId) === true) {
    storage.transactionSync(() => {
      BootSql.setPlaceUntil(sql, answer.until);
    });
    return true;
  }
  storage.transactionSync(() => {
    if (JobsSql.countOpen(sql) === 0) return;
    BootSql.restartWait(sql, after);
    BootSql.recordAnswer(
      sql,
      answer === undefined
        ? "waiting for a place: githost couldn't ask how many of its owner's agents are running"
        : "waiting for a place: " +
            String(answer.taken) +
            " of its owner's " +
            String(answer.places) +
            " agents at once are running",
    );
    queueAsk(context, after + ASK_MAX_MS);
  });
  return false;
}

/**
 * A container's report: its place renewed when it's near its end. The Tenant keeps whatever a holder
 * says it holds, whatever the number, so only a place this container still has is claimed that way.
 * One running without (booted to stop or retire, or its lease lapsed while the Tenant didn't answer)
 * may only take a free place: it runs on, since nobody's turn is cut short, and says so meanwhile.
 */
async function renewPlace(context: Ctx.Context, now: number): Promise<void> {
  const { agentId, ownerId, runnerId } = context.entity;
  if (agentId === null) return;
  const until = BootSql.selectPlaceUntil(context.sql);
  if (until !== null && until - now > RENEW_MS) return;
  const holds = until !== null && until > now;
  const answer = await context.ports.askPlace(ownerId, runnerId, {
    holds,
    wants: !holds,
  });
  if (answer === undefined) return;
  context.storage.transactionSync(() => {
    if (holds || answer.granted.includes(runnerId))
      BootSql.setPlaceUntil(context.sql, answer.until);
    else
      BootSql.recordAnswer(
        context.sql,
        "running without a place: " +
          String(answer.taken) +
          " of its owner's " +
          String(answer.places) +
          " agents at once are running",
      );
  });
}

/** The container is gone: its place goes back for the next of its owner's agents. */
async function givePlaceBack(context: Ctx.Context): Promise<void> {
  const { agentId, ownerId, runnerId } = context.entity;
  if (agentId === null) return;
  const answer = await context.ports.askPlace(ownerId, runnerId, {
    holds: false,
    wants: false,
  });
  // Not heard: it runs out within its lease anyway.
  if (answer !== undefined)
    context.storage.transactionSync(() => {
      BootSql.setPlaceUntil(context.sql, null);
    });
}

/** The aspect's one message: `boot/ask`. */
async function receiveBootMessage(
  access: Queue.ReceiveAccess<Ctx.Context>,
  _message: BootMessage,
): Promise<void> {
  await receiveAsk(access.context);
}

const bootPolicies: Queue.Policies<BootMessage> = {
  "boot/ask": {
    kind: "must-not-be-lost",
    why: "A job for a container nobody starts waits forever. Queued so the start is off the request path and asked for again on a schedule.",
    cost: 1,
  },
};

export type { BootMessage as Message };
export {
  ASK_FIRST_MS,
  GIVE_UP_MS,
  NEVER_ASKED,
  bootPolicies as policies,
  givePlaceBack,
  queueAsk,
  renewPlace,
  receiveBootMessage as receive,
};
