// The sessions aspect's ops: how a session moves, what the runner says of its sessions, and its
// reconcile (design/runner-queue.md; the gateway's runner-queue-sql.ts, rekeyed to account ids).
// Every move the runner made, rather than one githost asked for, is told to the agent's Account
// through the outbox.
import type { RanOn } from "@githost/lib/agent-model";
import { failedCause } from "@githost/lib/failed-turn";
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
  /** Its Remote Control link, as its runner said it (an ack or a report): told only when it's new. */
  readonly remoteControlUrl?: string | undefined;
  /**
   * Out of stopping into `state`: a renewal its runner never answered, whose old session was never
   * ended there (jobs-ops.ts finish). Nothing else leaves stopping but for ended.
   */
  readonly unstop?: boolean | undefined;
  /** What its newest answer really ran on, as a report said it: told only when it's new. */
  readonly ran?: RanOn | undefined;
  /** The cause it shares with other moves: one runner report ending several sessions. */
  readonly incident?: string | undefined;
  /** Asleep because its machine stopped under its turn, and how: its Account wakes it (cut-ops.ts). */
  readonly cut?: string | undefined;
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
      remoteControlUrl: s.remoteControlUrl,
      ran: SessionsSql.ranOfRow(s.ran),
      incident: o.incident ?? null,
      cut: o.cut,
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
  // A new link is told even when nothing else moved: a respawn says the same one, which tells nobody,
  // and a resume that couldn't reattach says its new one.
  const linked =
    o.remoteControlUrl === undefined
      ? undefined
      : SessionsSql.setRemoteControlUrl(sql, id, o.remoteControlUrl);
  // So is what it ran on: the row read last has both.
  const ran =
    o.ran === undefined ? undefined : SessionsSql.setRan(sql, id, o.ran);
  const noted = ran ?? linked;
  if (before.state === "stopping" && state !== "ended" && o.unstop !== true) {
    if (o.nativeId !== undefined) {
      const named = SessionsSql.setNativeId(sql, id, o.nativeId);
      if (named !== undefined && o.quiet !== true)
        tellOf(context, named, o, now);
    }
    return undefined;
  }
  if (before.state === state && o.nativeId === undefined) {
    if (noted !== undefined && o.quiet !== true) tellOf(context, noted, o, now);
    return undefined;
  }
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

/** Claude Code's words for its owner's usage limit, in a failed turn's why. */
/**
 * Claude Code's words for its owner's usage limit, in a failed turn's why: "You've hit your (weekly)
 * limit", "Claude usage limit reached", "5-hour limit reached". Narrow, so a failure that only
 * mentions a limit (a prompt too long, a context limit) stays a failure.
 */
const LIMIT_WORDS =
  /\bhit your (?:[\w-]+ )?limit\b|\busage limit\b|\b(?:5-hour|weekly|daily|session|opus|sonnet) limit reached\b/i;

/** How long a session asleep on a limit that named no reset waits before it's woken to try again. */
const LIMIT_RETRY_MS = 3_600_000;

/**
 * Waits on the limit in a row after which it isn't woken to try again: its maker hears it's still
 * waiting (as a refused wake, once), rather than hourly wakes failing unseen for ever.
 */
const LIMIT_WAITS_MAX = 24;

/**
 * `PUT /sessions/:id/state`: only a live session sleeps or wakes. 404 for an unknown session. One
 * asleep because its last turn failed says why, as a wake that couldn't start does, and isn't woken
 * for it: what failed for good would fail again. One asleep on its owner's Claude limit says until
 * when (`until`, with no why), and the agent's Account holds its wakes till then. A why that is
 * that limit in words (LIMIT_WORDS: a githostd from before it told the limit apart, still running
 * in a container started then) is taken as a wait of LIMIT_RETRY_MS: never a failure for good,
 * which nothing would wake, and whose notice ("couldn't be woken") isn't true. LIMIT_WAITS_MAX
 * such waits in a row end the waiting, said to its maker once.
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
  const limit =
    state === "asleep" &&
    (why !== undefined ? LIMIT_WORDS.test(why) : until !== undefined);
  // Waits on the limit in a row; anything else it sleeps for starts the count again.
  const waits = limit ? s.limitWaits + 1 : 0;
  if (state === "asleep" && waits !== s.limitWaits)
    SessionsSql.setLimitWaits(context.sql, id, waits);
  return {
    found: true,
    moved: moveSession(
      context,
      id,
      state,
      now,
      state === "asleep" ? asleepAs(why, until, waits, now) : {},
    ),
  };
}

/**
 * When a limit said in words resets: "resets 2am (UTC)", "resets 3:30pm (UTC)", as Claude Code
 * writes it, with no date, so the next such time after `now` (ms). Undefined when it doesn't say.
 */
function resetsAt(words: string, now: number): number | undefined {
  const m = /\bresets (\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(UTC\)/i.exec(words);
  if (m === null) return undefined;
  const hour = Number(m[1]);
  const minute = m[2] === undefined ? 0 : Number(m[2]);
  if (hour < 1 || hour > 12 || minute > 59) return undefined;
  const h24 = (hour % 12) + (m[3]?.toLowerCase() === "pm" ? 12 : 0);
  const day = new Date(now);
  const at = Date.UTC(
    day.getUTCFullYear(),
    day.getUTCMonth(),
    day.getUTCDate(),
    h24,
    minute,
  );
  return at > now ? at : at + 86_400_000;
}

/**
 * Why a session's last turn failed, as its cause (failed-turn.ts): what its runner says may be the
 * turn's own error text, which is part of the transcript, while this reaches whoever sees the session.
 */
const turnFailed = (why: string): string =>
  "its last turn failed: " +
  failedCause(why.replace(/^its last turn failed: ?/, "").trimStart());

/** How a session reported asleep sleeps: plainly, until a limit resets, or failed. */
function asleepAs(
  why: string | undefined,
  until: number | undefined,
  limitWaits: number,
  now: number,
): MoveOptions {
  if (limitWaits >= LIMIT_WAITS_MAX)
    return {
      why:
        "failed: still on its owner's Claude usage limit after " +
        String(limitWaits) +
        " waits in a row, so it isn't woken again until someone does",
    };
  if (why !== undefined && limitWaits === 0)
    return { why: "failed: " + turnFailed(why) };
  return {
    until:
      until ??
      (why !== undefined
        ? (resetsAt(why, now) ?? now + LIMIT_RETRY_MS)
        : undefined),
  };
}

/** A disk free this far from what's stored is written: what's read of a runner once it's gone. */
const DISK_STEP = 1 << 30;
/** A folder this far from its stored size (or a tenth of it, if more) is written. */
const FOLDER_STEP = 256 << 20;

function moved(
  stored: number | null | undefined,
  now: number | null,
  step: number,
): boolean {
  if (stored === undefined || stored === null || now === null)
    return stored !== now;
  return Math.abs(now - stored) >= Math.max(step, stored / 10);
}

/**
 * A report heard: held in memory (`context.heard`), and written only when what's stored would
 * mislead once the object is gone (MECHANISMS.md rule 3). So the first report since the object
 * started writes (the runner row and its folders), and after it only a change: whether it keeps
 * budgets, what stands on it (its conditions), its disk free by DISK_STEP, its folders' set or one's size by FOLDER_STEP. A report
 * that changes nothing writes nothing.
 */
function noteHeard(
  context: Ctx.Context,
  report: RunnerQueue.Report,
  now: number,
): void {
  const sql = context.sql;
  const before = context.heard;
  const diskFree = report.disk_free ?? null;
  const conditions = report.conditions ?? [];
  const folders = report.folders.map((f) => ({
    agent: f.agent.toLowerCase(),
    bytes: f.bytes,
  }));
  let storedDiskFree = before?.storedDiskFree ?? null;
  if (
    before === undefined ||
    report.budgets !== context.entity.budgets ||
    !sameConditions(conditions, context.entity.conditions) ||
    moved(storedDiskFree, diskFree, DISK_STEP)
  ) {
    const entity = RunnerSql.seen(
      sql,
      now,
      diskFree,
      report.budgets,
      conditions,
    );
    if (entity !== undefined) context.entity = entity;
    storedDiskFree = diskFree;
  }
  let storedFolders = before?.storedFolders;
  if (
    storedFolders === undefined ||
    storedFolders.size !== folders.length ||
    folders.some((f) =>
      moved(storedFolders?.get(f.agent), f.bytes, FOLDER_STEP),
    )
  ) {
    SessionsSql.replaceFolders(sql, folders, now);
    storedFolders = new Map(folders.map((f) => [f.agent, f.bytes]));
  }
  context.heard = {
    at: now,
    diskFree,
    folders: folders.map((f) => ({ ...f, at: now })),
    storedDiskFree,
    storedFolders,
  };
  context.entity = withHeard(context.entity, context.heard);
}

function sameConditions(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((c, i) => c === b[i]);
}

/** The runner row with what was heard since the object started in place of what's stored. */
function withHeard(
  entity: RunnerQueue.Val,
  heard: Ctx.Heard | undefined,
): RunnerQueue.Val {
  return heard === undefined
    ? entity
    : { ...entity, seenAt: heard.at, diskFree: heard.diskFree };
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
  noteHeard(context, report, now);
  const stop: string[] = [];
  const unknown: string[] = [];
  const moved: RunnerQueue.QueueSession[] = [];
  const held = new Set<string>();
  // The sessions this report ends unasked share one cause: their makers hear one line for them all.
  const incident = "runner:" + context.entity.runnerId + ":" + String(now);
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
            incident,
          })
        : moveSession(context, s.session, s.state, now, {
            // Said again each report: only a new one is a move.
            nativeId: s.native_id === mine.nativeId ? undefined : s.native_id,
            remoteControlUrl: s.remote_control_url,
            ran: s.ran,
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
export { moveSession, reconcile, sessionState, withHeard };
