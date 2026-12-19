// The jobs aspect's ops (design/runner-queue.md; the gateway's runner-queue-sql.ts, rekeyed to
// account ids): enqueue, take, and the answer to a job, with what each does to its sessions. Each
// runs inside the caller's transaction and makes no subrequest.
import type { AgentSize } from "@githost/lib/agent-size";
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import type * as Ctx from "../runner-queue-context.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import * as SessionsOps from "../sessions/sessions-ops.ts";
import * as SessionsSql from "../sessions/sessions-sql.ts";
import * as ForgetActor from "../boot/forget-actor.ts";
import * as AnswerActor from "./answer-actor.ts";
import * as JobsSql from "./jobs-sql.ts";
import { idleTimeoutOf } from "./idle-timeout.ts";

function refuse(type: RunnerQueue.EnqueueRefusal, message: string): never {
  throw new HttpError({ status: 409, type, message });
}

/**
 * A cap reached: refused by name, and logged, so a runner at its cap shows in the logs before its
 * owner asks. The caps are one runner's, one machine's, not a plan's: an
 * owner with more work registers more runners.
 */
function full(
  runner: RunnerQueue.Val,
  type: "jobs-full" | "sessions-full",
  message: string,
): never {
  console.warn(
    JSON.stringify({ event: "runner-queue/" + type, runner: runner.runnerId }),
  );
  return refuse(type, message);
}

/**
 * How long a stop or retire may go unanswered before it's settled as its runner's failure: a
 * container's boot gives up at ten minutes, and githostd's last save is bounded at eight.
 */
const STOP_BOUND_MS = 25 * 60_000;

/** A stop or retire not done STOP_BOUND_MS after it was queued fails, as an unanswered one (1 move). */
function settleOverdue(
  context: Ctx.Context,
  job: JobsSql.JobRow,
  now: number,
): RunnerQueue.QueueSession[] {
  if (job.state === "done" || now - job.createdAt < STOP_BOUND_MS) return [];
  return finish(
    context,
    job,
    {
      ok: false,
      error:
        "its runner didn't answer within " +
        String(STOP_BOUND_MS / 60_000) +
        " minutes",
    },
    now,
  );
}

/**
 * `POST /jobs`: queue a job, and move the sessions it's about: a start opens its session
 * (starting), a stop or retire has its session stopping, a fresh both. A runner runs only its own
 * owner's agents. A wake, stop or retire already waiting is the one. A stop or retire is never
 * refused for the jobs waiting: refused, its session would go on running with nobody told. It also
 * cancels what no runner has taken of its session, so a start still in line never starts.
 */
function enqueue(
  context: Ctx.Context,
  body: RunnerQueue.EnqueueBody,
  now: number,
): RunnerQueue.EnqueueAnswer {
  const sql = context.sql;
  const r = context.entity;
  let spec = body.spec;
  if (r.revokedAt !== null) return refuse("revoked", "This runner was removed");
  if (r.ownerId !== body.ownerId)
    return refuse("wrong-owner", "A runner runs only its owner's agents");
  if (r.agentId !== null && r.agentId !== body.agentId)
    return refuse("wrong-agent", "This container is another agent's");
  // A remove is for a container's home, where a full disk leaves nothing else to free it. On a person's
  // own computer it would let whoever may stop the agent delete files on that person's machine.
  if (spec.kind === "remove" && r.kind !== "container")
    throw new HttpError({
      status: 422,
      type: "not-a-container",
      message:
        "Removing a folder is for an agent's container; on a computer of its owner's, they remove it there",
    });
  const ends = spec.kind === "stop" || spec.kind === "retire";
  const opens =
    spec.kind === "start" || spec.kind === "fresh" || spec.kind === "resume";
  // The same session's opening asked again (an answer lost on the way, and its sender's retry): the
  // job it queued, whatever has become of it, so a retry never trips on its own first try. Judged
  // before the limits, which that first try counts toward.
  if (opens) {
    const s = SessionsSql.selectSession(sql, spec.session);
    const opened =
      s?.agentId === body.agentId
        ? JobsSql.selectOpening(sql, spec.session)
        : undefined;
    if (opened !== undefined) return { jobId: opened };
  }
  if (!ends && JobsSql.countOpen(sql) >= JobsSql.MAX_OPEN_JOBS)
    return full(
      r,
      "jobs-full",
      "This runner has " +
        String(JobsSql.MAX_OPEN_JOBS) +
        " jobs waiting, its most: let it catch up, or register another runner",
    );
  const starts = spec.kind === "start" || spec.kind === "resume";
  if (opens) {
    // Refused here, not by the runner, so whoever asks hears it now and a renewed session goes on.
    // Not for githost's own container: its next one boots from githost's image, plugin and all, and
    // the engine counts its spend at the door whatever runs inside. What the last one reported (an
    // older image, say) says nothing about the next, and nobody could act on the refusal.
    if (spec.agent.budget && r.budgets === false && r.agentId === null)
      return refuse(
        "no-plugin",
        "This runner can't keep a budget: it has no githost plugin",
      );
    if (SessionsSql.selectSession(sql, spec.session) !== undefined)
      return refuse("session-exists", "That session exists already");
    const live = SessionsSql.selectLive(sql);
    // One live session per agent (its Account holds the same rule for the agent as a whole).
    const mine = live.find((s) => s.agentId === body.agentId);
    if (starts && mine !== undefined)
      return refuse("busy", "The agent has a live session here");
    if (spec.kind === "fresh" && (mine === undefined || mine.id !== spec.ends))
      return refuse("no-session", "A fresh session ends the agent's live one");
    // Renewing a start no runner took yet: nothing runs to end, so the start goes, as a stop of it
    // would, and the renewal is the agent's start. One a runner took is its runner's to end.
    const untaken =
      spec.kind === "fresh" && mine?.state === "starting"
        ? JobsSql.selectUntaken(sql, mine.id)
        : undefined;
    if (spec.kind === "fresh" && mine !== undefined && untaken !== undefined) {
      JobsSql.markDone(
        sql,
        untaken.id,
        { ok: false, error: "renewed before a runner took it" },
        now,
      );
      SessionsOps.moveSession(context, mine.id, "ended", now, {
        why: "renewed",
      });
      const { ends: _ends, ...rest } = spec;
      spec = { ...rest, kind: "start" };
    }
    if (starts && live.length >= SessionsSql.MAX_LIVE_SESSIONS)
      return full(
        r,
        "sessions-full",
        "This runner keeps " +
          String(SessionsSql.MAX_LIVE_SESSIONS) +
          " sessions, its most: retire one, or register another runner",
      );
  } else {
    // A retire for a session this queue has forgotten still deletes the agent's folder: the
    // session is noted again, ended, for the job to name.
    if (
      (spec.kind === "retire" || spec.kind === "remove") &&
      SessionsSql.selectSession(sql, spec.session) === undefined
    )
      SessionsSql.insertSession(sql, {
        id: spec.session,
        agentId: body.agentId,
        agentLogin: spec.agent.login.toLowerCase(),
        state: "ended",
        since: now,
        why: "forgotten",
      });
    const s = SessionsSql.selectSession(sql, spec.session);
    if (s === undefined || s.agentId !== body.agentId)
      return refuse("no-session", "No such session for that agent here");
    // A remove is for the agent's folder, which outlives its sessions.
    if (s.state === "ended" && spec.kind !== "retire" && spec.kind !== "remove")
      return refuse("ended", "That session has ended");
    // Each remove is its own: two for different folders are two jobs.
    const waiting =
      spec.kind === "remove"
        ? undefined
        : JobsSql.selectWaiting(sql, spec.session, spec.kind);
    if (waiting !== undefined) {
      // Asked again past its bound: it's settled now, and the agent may start again.
      const job = JobsSql.selectJob(sql, waiting);
      if (job !== undefined && ends) settleOverdue(context, job, now);
      return { jobId: waiting };
    }
    const untaken = ends ? JobsSql.selectUntaken(sql, spec.session) : undefined;
    if (untaken !== undefined) {
      JobsSql.markDone(
        sql,
        untaken.id,
        { ok: false, error: "stopped before a runner took it" },
        now,
      );
      const was = JobsSql.stored(untaken).spec;
      if (was.kind !== "wake") {
        // A resume's conversation is still there to resume.
        SessionsOps.moveSession(context, spec.session, "ended", now, {
          why: spec.kind === "stop" ? "stopped" : "retired",
          nativeId: was.native_id,
        });
        // A renewal's old session is the one still there to stop.
        if (was.ends !== undefined) spec = { ...spec, session: was.ends };
        else if (spec.kind === "stop") return { jobId: untaken.id };
      }
    }
  }
  // Kept for a renewal that fails: the old session goes back as it was (finish).
  if (spec.kind === "fresh" && spec.ends !== undefined) {
    const old = SessionsSql.selectSession(sql, spec.ends);
    spec = {
      ...spec,
      ends_asleep: old?.state === "asleep" ? true : undefined,
    };
  }
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  JobsSql.insertJob(sql, { id, agentId: body.agentId, spec }, now);
  // A container's session asleep, with nothing under way for it: nothing runs, and its home is as last
  // saved, so it's stopped now. Booting a container to stop it could only fail where its home no
  // longer fits its disk (keys-lead's). This rests on `asleep` meaning saved: githostd tells githost a
  // session is asleep only after its save (runner.rs tell_asleep). Anything that ever set a container's
  // session asleep before saving would lose that work here.
  if (
    r.kind === "container" &&
    spec.kind === "stop" &&
    SessionsSql.selectSession(sql, spec.session)?.state === "asleep" &&
    JobsSql.countOpenFor(sql, spec.session) === 1
  ) {
    const job = JobsSql.selectJob(sql, id);
    if (job !== undefined) finish(context, job, { ok: true }, now);
    return { jobId: id };
  }
  if (opens)
    SessionsSql.insertSession(sql, {
      id: spec.session,
      agentId: body.agentId,
      agentLogin: spec.agent.login.toLowerCase(),
      state: "starting",
      since: now,
      why: null,
    });
  if (spec.kind === "fresh" && spec.ends !== undefined)
    SessionsOps.moveSession(context, spec.ends, "stopping", now, {
      quiet: true,
    });
  if (ends)
    SessionsOps.moveSession(context, spec.session, "stopping", now, {
      quiet: true,
    });
  return { jobId: id };
}

/** The jobs that open a session. */
const OPENS: ReadonlySet<RunnerQueue.JobKind> = new Set([
  "start",
  "resume",
  "fresh",
]);

/** The jobs that run a session, which a container of another size than its start asked is held back from. */
const RUNS: ReadonlySet<RunnerQueue.JobKind> = new Set([
  "start",
  "resume",
  "fresh",
  "wake",
]);

/** How long a job waits for a container of its size before the one running takes it anyway. */
const RESIZE_WAIT_MS = 3 * 60_000;

/** Most jobs one push hands at once; the rest go at the next answer, which offers again. */
const PUSH_BURST = 8;

/**
 * Whether `next` is held back from the container asking, so it ends and the next one starts at the
 * size its agent's start asked (audit #35, size-restart): the container says a size (`size`), and it
 * isn't the runner's; the job runs a session; nothing runs there now; and the job hasn't waited
 * RESIZE_WAIT_MS. With nothing to take and nothing running, githostd ends its container, and the boot
 * that the queued job asks for starts one at the runner's size (the engine's kv, set at each boot).
 * Past the wait, or with a session running, the container takes it at the size it has, and the size
 * applies at its next start.
 */
function resizing(
  context: Ctx.Context,
  next: JobsSql.JobRow,
  now: number,
  size: AgentSize | undefined,
): boolean {
  const want = context.entity.size;
  return (
    size !== undefined &&
    want !== null &&
    want !== size &&
    RUNS.has(next.kind) &&
    JobsSql.busy(context.sql) === 0 &&
    now - next.createdAt < RESIZE_WAIT_MS
  );
}

/**
 * How a job is handed: `take` leases it LEASE_MS and offers it again when that lapses; `push` holds it
 * while connected. A take answered once the runner's socket is open (`connected`) holds it as a push
 * does, since from then on a lapse is a failure.
 */
type HandMode =
  | {
      readonly kind: "take";
      readonly size?: AgentSize | undefined;
      readonly connected: boolean;
    }
  | { readonly kind: "push" };

/**
 * A job as its runner is handed it, first or again: what was asked, with what's decided only now, its
 * machine's idle timeout (idle-timeout.ts).
 */
function handed(j: JobsSql.JobRow, until: number): RunnerQueue.Job {
  const spec = JobsSql.stored(j).spec;
  const idle = idleTimeoutOf(spec);
  return {
    ...spec,
    ...(idle === undefined ? {} : { idle_timeout_minutes: idle }),
    id: j.id,
    lease_until: until,
  };
}

/**
 * The next job for the runner, leased, or undefined: take's and the socket's one path, so what holds
 * for one holds for the other. Dead leases fail first, as the runner's answer would: one lapsed
 * MAX_TRIES times or SILENT_MS past, and under `push` any lease past its hold (SILENT_MS from when it
 * was handed), since a pushed job is never offered twice by a lapse. A start or wake waits while the
 * running sessions fill the capacity, without holding up other jobs. A start, resume or renewal whose
 * session has ended meanwhile is never run (audit #35, stale-opening): stopped past its bound while a
 * container held the job, which went back in line when that container ended, it would end the agent's
 * live session for one that can't start. Done quietly, as its session's end was told.
 */
function hand(
  context: Ctx.Context,
  now: number,
  mode: HandMode,
): RunnerQueue.Job | undefined {
  const sql = context.sql;
  if (context.entity.revokedAt !== null) return undefined;
  const held = mode.kind === "push" || mode.connected;
  failDead(context, now, held);
  const room = context.entity.capacity - JobsSql.busy(sql);
  let next = JobsSql.selectNext(sql, now, room);
  while (
    next !== undefined &&
    OPENS.has(next.kind) &&
    SessionsSql.selectSession(sql, next.session)?.state === "ended"
  ) {
    JobsSql.markDone(
      sql,
      next.id,
      { ok: false, error: "its session ended before a runner ran it" },
      now,
    );
    next = JobsSql.selectNext(sql, now, room);
  }
  if (next === undefined) return undefined;
  if (mode.kind === "take" && resizing(context, next, now, mode.size))
    return undefined;
  const until = now + (held ? JobsSql.SILENT_MS : JobsSql.LEASE_MS);
  const leased = JobsSql.lease(sql, next.seq, until);
  // A wake takes its place now: the runner is starting it.
  if (
    leased.kind === "wake" &&
    SessionsSql.selectSession(sql, leased.session)?.state === "asleep"
  )
    SessionsOps.moveSession(context, leased.session, "running", now);
  return handed(leased, until);
}

/**
 * Leases that won't be answered, failed as the runner's answer would (at most 20 a call): lapsed for
 * the last time or SILENT_MS past; with `held`, any lapsed one (a pushed job's hold is SILENT_MS).
 */
function failDead(context: Ctx.Context, now: number, held: boolean): void {
  const dead = held
    ? JobsSql.selectLapsed(context.sql, now)
    : JobsSql.selectDead(context.sql, now);
  for (const j of dead)
    finish(
      context,
      j,
      {
        ok: false,
        error:
          !held && j.tries >= JobsSql.MAX_TRIES
            ? "not acknowledged after " + String(JobsSql.MAX_TRIES) + " leases"
            : "its runner took it and never answered",
      },
      now,
    );
}

/** `POST /jobs/take`: the next job, or null (`hand`). `connected`: the runner's socket is open too. */
function take(
  context: Ctx.Context,
  now: number,
  connected: boolean,
  size?: AgentSize,
): RunnerQueue.TakeAnswer {
  return { job: hand(context, now, { kind: "take", size, connected }) ?? null };
}

/**
 * What a self-hosted runner's socket is handed now: the jobs it already holds (pushed before, not yet
 * answered: it may have restarted and lost them, and ignores one it's running), then new ones while
 * there's room, PUSH_BURST at most. `again` false on a push after an answer, when what it holds it has.
 * A removed runner is handed nothing, not even what it held: those are handed again by renewHeld, not
 * `hand`, so they're refused here as `hand` refuses new ones.
 */
function push(
  context: Ctx.Context,
  now: number,
  again: boolean,
): RunnerQueue.Job[] {
  if (context.entity.revokedAt !== null) return [];
  const jobs: RunnerQueue.Job[] = again
    ? JobsSql.renewHeld(context.sql, now + JobsSql.SILENT_MS).map((j) =>
        handed(j, j.leaseUntil ?? now),
      )
    : [];
  for (let i = 0; i < PUSH_BURST; i++) {
    const job = hand(context, now, { kind: "push" });
    if (job === undefined) break;
    jobs.push(job);
  }
  return jobs;
}

/**
 * `POST /ended` from a container: what its githostd had taken is offered again (JobsSql.releaseHeld).
 * A wake took its session's place as it was taken; the session goes back to waiting for it, quietly,
 * since to its agent it's still being woken. How many jobs there were.
 */
function releaseHeld(context: Ctx.Context, now: number): number {
  let again = 0;
  for (const j of JobsSql.releaseHeld(context.sql))
    // A stop is done: the container that ended has stopped its session. Queued again, it would only
    // boot another container, maybe into the same full disk. A retire goes again, for its folder.
    if (j.kind === "stop") finish(context, j, { ok: true }, now);
    else {
      if (j.kind === "wake")
        SessionsOps.moveSession(context, j.session, "asleep", now, {
          quiet: true,
        });
      again++;
    }
  return again;
}

/**
 * A self-hosted runner lost (link-actor.ts): what it held goes back in line, to be handed when it
 * returns. Unlike a container's end, a stop isn't done by it: the computer may still be running the
 * session, so the stop waits for it, bounded as every stop is. A wake took its session's place as it
 * was handed; the session goes back to waiting for it, quietly. How many jobs there were.
 */
function requeueHeld(context: Ctx.Context, now: number): number {
  const held = JobsSql.releaseHeld(context.sql);
  for (const j of held)
    if (j.kind === "wake")
      SessionsOps.moveSession(context, j.session, "asleep", now, {
        quiet: true,
      });
  return held.length;
}

const failed = (result: RunnerQueue.JobResult): string =>
  "failed: " + (result.error ?? "the runner couldn't start it");

/**
 * What a job's answer does to its sessions. `up`: the machine it was for is known to be there; false
 * when githost gave up on one that never came.
 */
function finish(
  context: Ctx.Context,
  j: JobsSql.JobRow,
  result: RunnerQueue.JobResult,
  now: number,
  up = true,
): RunnerQueue.QueueSession[] {
  const sql = context.sql;
  JobsSql.markDone(sql, j.id, result, now);
  const spec = JobsSql.stored(j).spec;
  const move = SessionsOps.moveSession;
  const opts = {
    nativeId: result.native_id,
    workdir: result.workdir,
    remoteControlUrl: result.remote_control_url,
  };
  const moved: (RunnerQueue.QueueSession | undefined)[] = [];
  switch (j.kind) {
    case "resume":
      // Running either way: resumed, or fresh in its folder; the agent's record hears which.
      moved.push(
        result.ok
          ? move(context, j.session, "running", now, {
              ...opts,
              why:
                result.resumed === true
                  ? "resumed"
                  : "fresh: " + (result.why ?? "the runner started it fresh"),
            })
          : move(context, j.session, "ended", now, { why: failed(result) }),
      );
      break;
    case "start":
      moved.push(
        result.ok
          ? move(context, j.session, "running", now, opts)
          : move(context, j.session, "ended", now, { why: failed(result) }),
      );
      break;
    case "wake":
      // A wake that failed leaves the session asleep, to be woken again. Its why tells that from a
      // session that just went to sleep, whose Inbox wakes it at once for what waits.
      moved.push(
        result.ok
          ? move(context, j.session, "running", now, opts)
          : move(context, j.session, "asleep", now, {
              ...opts,
              why: failed(result),
            }),
      );
      break;
    case "fresh":
      // The old session is renewed only once its runner says it ended it, or that it wasn't there.
      // Without that (no answer, a lapsed lease, a boot given up, or a failure before the end), it
      // may still run: it goes back, from the stopping its renewal put it in, to what it was. Taken as
      // renewed, a session still running would be lost to its agent, which goes on working where
      // nobody can reach it. Asleep when its machine isn't known to be up: with no machine there's no
      // report, so nothing would ever correct a running. Either is settled by the runner's next
      // report, if there is one.
      // The new one settles first: an agent has one live session, so the old one goes back only
      // once the new one has ended.
      const renewed =
        spec.ends !== undefined && (result.ok || result.ended !== undefined);
      if (spec.ends !== undefined && renewed)
        moved.push(
          move(context, spec.ends, "ended", now, {
            why: "renewed",
            kept:
              result.ended?.kind === "ended" ? result.ended.kept : result.kept,
          }),
        );
      moved.push(
        result.ok
          ? move(context, j.session, "running", now, opts)
          : move(context, j.session, "ended", now, { why: failed(result) }),
      );
      // Unless a stop for it waits: that one settles it.
      if (
        spec.ends !== undefined &&
        !renewed &&
        JobsSql.countOpenFor(sql, spec.ends) === 0
      )
        moved.push(
          move(
            context,
            spec.ends,
            up && spec.ends_asleep !== true ? "running" : "asleep",
            now,
            { unstop: true, why: Inbound.NOT_RENEWED },
          ),
        );
      break;
    case "stop":
      moved.push(
        move(context, j.session, "ended", now, {
          // Given up on, or failed there: it may still be running, so it isn't said to be stopped.
          // The runner is told to stop it when it next reports it (reconcile).
          why: result.ok
            ? "stopped"
            : "stopped, not confirmed: " +
              (result.error ?? "the runner couldn't stop it"),
          kept: result.kept,
        }),
      );
      break;
    case "open":
      // Its machine is up for a visit; its session stays as it was, asleep.
      break;
    case "remove":
      // No session moves: whoever asked hears how it went, and the agent too.
      AnswerActor.queueAnswer(context, j, result, now);
      break;
    case "retire":
      moved.push(
        move(context, j.session, "ended", now, {
          kept: result.kept,
          why: result.ok
            ? "retired"
            : "retired; its folder was kept: " +
              (result.error ?? "the runner couldn't keep its work"),
        }),
      );
      if (result.ok) SessionsSql.removeFolder(sql, j.agentLogin);
      ForgetActor.queueForget(context, result.ok, now);
      break;
  }
  JobsSql.pruneDone(sql);
  SessionsSql.pruneEnded(sql, now);
  return moved.filter((m): m is RunnerQueue.QueueSession => m !== undefined);
}

/**
 * `POST /jobs/:id/ack`: the runner's answer. 404 when the job isn't this runner's; an answer to a
 * job already done changes nothing (a retried ack).
 */
function ack(
  context: Ctx.Context,
  id: string,
  result: RunnerQueue.JobResult,
  now: number,
): RunnerQueue.AckAnswer {
  const j = JobsSql.selectJob(context.sql, id);
  if (j === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such job here",
    });
  if (j.state !== "done") finish(context, j, result, now);
  const after = JobsSql.selectJob(context.sql, id);
  if (after === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such job here",
    });
  return { job: JobsSql.stored(after) };
}

/**
 * The jobs waiting to be taken fail with `why`, as the runner's own answer would: nothing will come
 * for them (boot-actor.ts). At most 20 a call. `nothingRuns`: the container isn't up, so a stop is done
 * already. A retire isn't: nobody kept its work.
 */
function failWaiting(
  context: Ctx.Context,
  why: string,
  nothingRuns: boolean,
  now: number,
): void {
  for (const job of JobsSql.selectTakeable(context.sql, now))
    finish(
      context,
      job,
      nothingRuns && job.kind === "stop"
        ? { ok: true }
        : { ok: false, error: why },
      now,
      false,
    );
}

/** A job no runner took fails with `why`, as the runner's own answer would (untaken-actor.ts). */
function failUntaken(
  context: Ctx.Context,
  job: JobsSql.JobRow,
  why: string,
  now: number,
): void {
  finish(context, job, { ok: false, error: why }, now, false);
}

export {
  STOP_BOUND_MS,
  ack,
  enqueue,
  failDead,
  failUntaken,
  failWaiting,
  releaseHeld,
  requeueHeld,
  push,
  settleOverdue,
  take,
};
