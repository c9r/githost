// A session cut off: its container ended while it was running, and not because githost asked (`cut`
// in POST /ended, from the engine's container-life.ts and never from inside the container). Nobody else will wake it, since nothing new
// waits for it and its person sees an agent asleep. So the queue wakes it, saying how it stopped, and
// the runner tells the agent to check its work before it goes on.
//
// A session whose own work stops its container (it runs out of memory, say) would go round for ever, at
// its person's expense. So MAX_CUTS in a row leaves it asleep with the reason, as a wake that couldn't
// start does. A row ends when the session goes to sleep by itself, or has run RAN_WELL_MS.
//
// The caller's transaction. Synchronous, with no subrequest.
import * as JobsSql from "../jobs/jobs-sql.ts";
import type * as Ctx from "../runner-queue-context.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import * as SessionsOps from "../sessions/sessions-ops.ts";
import * as SessionsSql from "../sessions/sessions-sql.ts";
import * as BootActor from "./boot-actor.ts";

/** The cut in a row that isn't woken from. */
const MAX_CUTS = 3;
/** A session that ran this long before a cut wasn't stopped by starting. */
const RAN_WELL_MS = 30 * 60_000;

/**
 * Put to sleep and wake what was running when the container ended. A session with a job in flight is
 * left to it: its lease lapses, and it's offered again.
 */
function cutOff(
  context: Ctx.Context,
  how: string,
  now: number,
): RunnerQueue.QueueSession[] {
  if (context.entity.kind !== "container") return [];
  const moved: RunnerQueue.QueueSession[] = [];
  for (const s of SessionsSql.selectLive(context.sql)) {
    if (s.state !== "running" || JobsSql.inFlight(context.sql, s.id)) continue;
    const m = cut(context, s, how, now);
    if (m !== undefined) moved.push(m);
  }
  return moved;
}

/**
 * Its runner says the machine stopped in the middle of the session's turn (`machine-stopped`): a
 * person's computer shut down under it, its githostd with it, and the new githostd found it so. Asleep,
 * saying how (`cut`), for the agent's Account to wake it: only that knows what holds the agent (a stop,
 * a spent budget, a goal done or cleared), and its wake reaches this runner as any other does. The
 * MAX_CUTS-th in a row is asleep, failed, and not woken. Not found: a 404. One that isn't running
 * is already settled, and moves no further.
 */
function stopped(
  context: Ctx.Context,
  id: string,
  now: number,
): {
  readonly found: boolean;
  readonly moved: RunnerQueue.QueueSession | undefined;
} {
  const { sql } = context;
  const s = SessionsSql.selectSession(sql, id);
  if (s === undefined) return { found: false, moved: undefined };
  if (s.state !== "running" || JobsSql.inFlight(sql, s.id))
    return { found: true, moved: undefined };
  const cuts = SessionsSql.setCuts(
    sql,
    s.id,
    now - s.since >= RAN_WELL_MS ? 1 : s.cuts + 1,
  );
  return {
    found: true,
    moved: SessionsOps.moveSession(
      context,
      s.id,
      "asleep",
      now,
      cuts < MAX_CUTS
        ? { cut: MACHINE_STOPPED }
        : {
            why: `failed: stopped ${String(cuts)} times in a row while it worked, the last time because ${MACHINE_STOPPED}`,
          },
    ),
  };
}

/** How a session's machine stopped under it, as its runner says it. */
const MACHINE_STOPPED = "its machine stopped in the middle of its turn";

/** One running session of a container cut off: asleep, and woken to carry on unless it's been cut MAX_CUTS in a row. */
function cut(
  context: Ctx.Context,
  s: SessionsSql.SessionRow,
  how: string,
  now: number,
): RunnerQueue.QueueSession | undefined {
  const { sql } = context;
  const agent = JobsSql.selectAgent(sql, s.id);
  const cuts = SessionsSql.setCuts(
    sql,
    s.id,
    now - s.since >= RAN_WELL_MS ? 1 : s.cuts + 1,
  );
  const wakes = agent !== undefined && cuts < MAX_CUTS;
  const m = SessionsOps.moveSession(
    context,
    s.id,
    "asleep",
    now,
    wakes
      ? {}
      : {
          why:
            "failed: " +
            (cuts < MAX_CUTS
              ? how
              : `stopped ${String(cuts)} times in a row while it worked, the last time because ${how}`),
        },
  );
  if (!wakes) return m;
  JobsSql.insertJob(
    sql,
    {
      id: crypto.randomUUID().replace(/-/g, "").slice(0, 16),
      agentId: s.agentId,
      spec: { kind: "wake", agent, session: s.id, cut: how },
    },
    now,
  );
  BootActor.queueAsk(context, now);
  return m;
}

export { MACHINE_STOPPED, MAX_CUTS, RAN_WELL_MS, cutOff, stopped };
