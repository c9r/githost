// The link aspect's ops: a self-hosted runner's socket (MECHANISMS.md §8, "Taking a job is pushed down
// that socket, not polled"; "Liveness without heartbeats").
//
// A person's computer holds one Hibernatable WebSocket to its queue, tagged `push`. Jobs go down it as
// they become its to run (`{"kind":"job","job":…}`): on connecting, and wherever the queue would have
// said "ready" (a job queued, an answer, a capacity change, a session asleep). A pushed job is held while
// the runner is connected, so it's handed once and written once (its lease), never offered again by a
// lapse; a socket that connects anew is handed again what it holds and hasn't answered, since the
// githostd behind it may have restarted, and githostd ignores one it's already running.
//
// Whether it's online is whether a `push` socket is open: the runtime keeps the sockets across
// hibernation, so connecting writes nothing. githostd pings ("ping"), and the runtime answers "pong"
// without waking the object (setWebSocketAutoResponse), keeping the time of the last ping. One alarm per
// connected runner every WATCH_MS reads that time: a socket silent past STALE_MS is closed as failed.
// Its last socket closing writes the row once (when and how it left) and queues `link/lost` for
// the grace (link-actor.ts). So a connected runner costs the watch's setAlarm and nothing else: 12 W an
// hour, §8's ceiling, and 0 for one that's offline.
import type { WebSocket } from "@cloudflare/workers-types";
import type * as Ctx from "../runner-queue-context.ts";
import * as JobsOps from "../jobs/jobs-ops.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import * as RunnerSql from "../runner-queue-sql.ts";
import * as LinkActor from "./link-actor.ts";

/** The tag on a self-hosted runner's own socket; api's take channel has none. */
const PUSH = "push";
/** How often the watch looks at a connected runner's socket. */
const WATCH_MS = 5 * 60_000;
/** A socket whose last ping is older than this is silent (githostd pings each minute). */
const STALE_MS = 3 * 60_000;
/** What githostd sends to be answered without waking the object, and the answer. */
const PING = "ping";
const PONG = "pong";
/** githostd closes with this reason when it's shutting down, rather than dropping. */
const SHUTDOWN_REASON = "shutdown";

/** What the queue keeps on each push socket: when it connected. */
interface LinkAttachment {
  readonly since: number;
}

function sinceOf(ws: WebSocket): number {
  const a = ws.deserializeAttachment() as unknown;
  const since: unknown =
    typeof a === "object" && a !== null ? Reflect.get(a, "since") : undefined;
  return typeof since === "number" ? since : 0;
}

/** The runner's open push sockets, newest first; `but` left out (one closing). */
function pushSockets(context: Ctx.Context, but?: WebSocket): WebSocket[] {
  return context.state
    .getWebSockets(PUSH)
    .filter((ws) => ws !== but && ws.readyState === 1)
    .sort((a, b) => sinceOf(b) - sinceOf(a));
}

/** Whether the runner is connected now: online, as placement reads it. */
function online(context: Ctx.Context): boolean {
  return pushSockets(context).length > 0;
}

function send(ws: WebSocket, frame: RunnerQueue.ChannelFrame): boolean {
  try {
    ws.send(JSON.stringify(frame));
    return true;
  } catch (error) {
    console.error("runner-queue: a socket send failed", error);
    return false;
  }
}

/**
 * Accept `server` as the runner's socket: the one it's handed jobs on from now. An older one is
 * closed (one githostd per runner; the new one is what's running), and the new one is handed what the
 * runner holds and what's ready. No row is written for connecting: only a lease per new job.
 */
function accept(context: Ctx.Context, server: WebSocket, now: number): void {
  const attachment: LinkAttachment = { since: now };
  context.state.acceptWebSocket(server, [PUSH]);
  server.serializeAttachment(attachment);
  for (const old of pushSockets(context, server))
    try {
      old.close(4001, "replaced");
    } catch {
      // Already closing.
    }
  const jobs = context.storage.transactionSync(() =>
    JobsOps.push(context, now, true),
  );
  for (const job of jobs) send(server, { kind: "job", job });
}

/**
 * Hand the connected runner what's become its to run, on its newest socket; and say "ready" to api's
 * take channel, if one waits. Nothing when nothing's ready.
 */
function offer(context: Ctx.Context, now: number): void {
  const newest = pushSockets(context)[0];
  if (newest !== undefined) {
    const jobs = context.storage.transactionSync(() =>
      JobsOps.push(context, now, false),
    );
    for (const job of jobs) send(newest, { kind: "job", job });
  }
  const waiting = context.state
    .getWebSockets()
    .filter((ws) => !context.state.getTags(ws).includes(PUSH));
  if (waiting.length === 0) return;
  const queued = JobsSql.countQueued(context.sql, now);
  if (queued === 0) return;
  for (const ws of waiting) send(ws, { kind: "ready", queued });
}

/** The last socket went, at `now` and `how`: the row says so (1 W) and the grace starts. */
function leave(
  context: Ctx.Context,
  now: number,
  how: RunnerQueue.LeftHow,
): void {
  const entity = context.storage.transactionSync(() => {
    const row = RunnerSql.left(context.sql, now, how);
    LinkActor.queueLost(context, now);
    return row;
  });
  if (entity !== undefined) context.entity = entity;
}

/** A socket closed (or errored). If it was the runner's last, it has left. */
function closed(
  context: Ctx.Context,
  ws: WebSocket,
  code: number,
  reason: string,
  now: number,
): void {
  if (!context.state.getTags(ws).includes(PUSH)) return;
  if (pushSockets(context, ws).length > 0) return;
  leave(
    context,
    now,
    code === 1000 && reason === SHUTDOWN_REASON ? "shutdown" : "failed",
  );
}

/**
 * The watch, at each alarm: a socket silent past STALE_MS is closed, and if none is left the runner
 * has failed; a job pushed and held past its hold fails, as never answered. The next watch time, or
 * undefined when nothing's connected (then no alarm is kept for it).
 */
function watch(context: Ctx.Context, now: number): number | undefined {
  const sockets = pushSockets(context);
  if (sockets.length === 0) return undefined;
  let left = 0;
  for (const ws of sockets) {
    const pinged =
      context.state.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
    if (now - Math.max(pinged, sinceOf(ws)) <= STALE_MS) {
      left++;
      continue;
    }
    try {
      ws.close(4002, "silent");
    } catch {
      // Already closing.
    }
  }
  if (left === 0) {
    leave(context, now, "failed");
    return undefined;
  }
  context.storage.transactionSync(() => JobsOps.failDead(context, now, true));
  return now + WATCH_MS;
}

/**
 * When the watch should next run, for the alarm: kept where it was set while that's within WATCH_MS,
 * so requests don't keep pushing it out; undefined when nothing's connected.
 */
function nextWatch(
  context: Ctx.Context,
  now: number,
  set: number | null,
): number | undefined {
  if (!online(context)) return undefined;
  return set !== null && set > now && set <= now + WATCH_MS
    ? set
    : now + WATCH_MS;
}

export type { LinkAttachment as Attachment };
export {
  PING,
  PONG,
  PUSH,
  SHUTDOWN_REASON,
  STALE_MS,
  WATCH_MS,
  accept,
  closed,
  nextWatch,
  offer,
  online,
  watch,
};
