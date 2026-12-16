// The sessions aspect's ops: how a session moves, what the runner says of its sessions, and its
// reconcile (design/runner-queue.md; the gateway's runner-queue-sql.ts, rekeyed to account ids).
// Every move the runner made, rather than one githost asked for, is told to the agent's Account
// through the outbox.
import * as OutboxActor from "../outbox/outbox-actor.ts";
import type * as Ctx from "../runner-queue-context.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import * as RunnerSql from "../runner-queue-sql.ts";
import * as SessionsSql from "./sessions-sql.ts";

interface MoveOptions {
  readonly nativeId?: string | undefined;
  readonly workdir?: string | undefined;
  readonly why?: string | undefined;
  /** A move githost asked for (a stop, a renew): the agent's record has it already. */
  readonly quiet?: boolean | undefined;
  /** Ending: what the runner kept of its work. */
  readonly kept?: readonly RunnerQueue.KeptWork[] | undefined;
  /** Asleep on its owner's Claude limit until then (ms): told to the agent's Account. */
  readonly until?: number | undefined;
}

function tellOf(
  context: Ctx.Context,
  s: SessionsSql.SessionRow,
  o: MoveOptions,
  now: number,
): void {
  OutboxActor.tell(
    context,
    {
      session: s.id,
      agentId: s.agentId,
      state: s.state,
      why: s.why,
      nativeId: s.nativeId,
      workdir: o.workdir ?? null,
      kept: o.kept ?? null,
      until: o.until ?? null,
    },
    now,
  );
}

/**
 * Move a session to `state`; the change, or undefined if it was already so. Ended is final, and
 * stopping goes only to ended: a start answered after its stop was queued keeps the session
 * stopping, its native id noted, for the stop to end.
 */
function moveSession(
  context: Ctx.Context,
  id: string,
  state: RunnerQueue.SessionState,
  now: number,
  o: MoveOptions = {},
): RunnerQueue.QueueSession | undefined {
  const sql = context.sql;
  const before = SessionsSql.selectSession(sql, id);
  if (before === undefined || before.state === "ended") return undefined;
  if (before.state === "stopping" && state !== "ended") {
    if (o.nativeId !== undefined) {
      const noted = SessionsSql.setNativeId(sql, id, o.nativeId);
      if (noted !== undefined && o.quiet !== true)
        tellOf(context, noted, o, now);
    }
    return undefined;
  }
  if (before.state === state && o.nativeId === undefined) return undefined;
  const after = SessionsSql.updateState(
    sql,
    id,
    state,
    now,
    o.nativeId ?? null,
    o.why ?? null,
  );
  if (after === undefined) return undefined;
  if (o.quiet !== true) tellOf(context, after, o, now);
  return SessionsSql.view(after);
}

/**
 * `PUT /sessions/:id/state`: only a live session sleeps or wakes. 404 for an unknown session. One
 * asleep because its last turn failed says why, as a wake that couldn't start does, and isn't woken
 * for it: what failed for good would fail again. One asleep on its owner's Claude limit says until
 * when (`until`, with no why), and the agent's Account holds its wakes till then.
 */
function sessionState(
  context: Ctx.Context,
  id: string,
  { state, why, until }: RunnerQueue.StateBody,
  now: number,
): {
  readonly found: boolean;
  readonly moved: RunnerQueue.QueueSession | undefined;
} {
  const s = SessionsSql.selectSession(context.sql, id);
  if (s === undefined) return { found: false, moved: undefined };
  if (s.state !== "running" && s.state !== "asleep")
    return { found: true, moved: undefined };
  // It finished what it was doing: whatever cut it off before is over.
  if (state === "asleep" && s.cuts > 0) SessionsSql.setCuts(context.sql, id, 0);
  return {
    found: true,
    moved: moveSession(
      context,
      id,
      state,
      now,
      state !== "asleep"
        ? {}
        : why !== undefined
          ? { why: "failed: " + why }
          : { until },
    ),
  };
}

/**
 * `POST /report`: the runner's reconcile. A session ended here but live there is to stop; one
 * unknown here is reported back; one the runner says ended has ended. Leaving a session out says
 * only that it isn't running there: a running one is asleep, an asleep one stays so (githost is the
 * record of what's asleep). Folders are replaced whole.
 */
function reconcile(
  context: Ctx.Context,
  report: RunnerQueue.Report,
  now: number,
): {
  readonly answer: RunnerQueue.ReportAnswer;
  readonly moved: RunnerQueue.QueueSession[];
} {
  const sql = context.sql;
  const entity = RunnerSql.seen(
    sql,
    now,
    report.disk_free ?? null,
    report.budgets,
  );
  if (entity !== undefined) context.entity = entity;
  SessionsSql.replaceFolders(sql, report.folders, now);
  const stop: string[] = [];
  const unknown: string[] = [];
  const moved: RunnerQueue.QueueSession[] = [];
  const held = new Set<string>();
  for (const s of report.sessions) {
    const mine = SessionsSql.selectSession(sql, s.session);
    if (s.state !== "ended") held.add(s.session);
    if (mine === undefined) {
      if (s.state !== "ended") unknown.push(s.session);
      continue;
    }
    if (mine.state === "ended") {
      if (s.state !== "ended") stop.push(s.session);
      continue;
    }
    // Starting and stopping wait for their jobs' answers; so does a session with a job in flight,
    // since the report may be older than the lease.
    if (mine.state === "starting" || mine.state === "stopping") continue;
    if (s.state !== "ended" && JobsSql.inFlight(sql, s.session)) continue;
    const m =
      s.state === "ended"
        ? moveSession(context, s.session, "ended", now, {
            why: s.why ?? "ended on the runner",
          })
        : moveSession(context, s.session, s.state, now, {
            nativeId: s.native_id,
          });
    if (m !== undefined) moved.push(m);
  }
  for (const s of SessionsSql.selectLive(sql)) {
    if (s.state !== "running" || held.has(s.id) || JobsSql.inFlight(sql, s.id))
      continue;
    const m = moveSession(context, s.id, "asleep", now);
    if (m !== undefined) moved.push(m);
  }
  return { answer: { stop, unknown }, moved };
}

export type { MoveOptions };
export { moveSession, reconcile, sessionState };
