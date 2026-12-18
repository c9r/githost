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
// without waking the object (setWebSocketAutoResponse), keeping the time of the last ping. A socket
// silent past STALE_MS is closed as failed wherever it's looked at: whenever anything asks whether the
// runner is online (a start's placement, an offer, the view), and by an alarm. While the runner runs a
// session or holds a job, that's every WATCH_MS, as its death has to move them within minutes. Idle, it's
// every IDLE_WATCH_MS, and only while its owner's Account was last told it's online (told-actor.ts).
// Its last socket closing writes the row once (when and how it left) and queues `link/lost` for the
// grace (link-actor.ts). So a connected computer costs the watch's setAlarm: 12 W an hour running
// agents, inside their active hours (§8's ceiling), and 4 idle.
import type { WebSocket } from "@cloudflare/workers-types";
import type * as Ctx from "../runner-queue-context.ts";
import * as JobsOps from "../jobs/jobs-ops.ts";
import * as JobsSql from "../jobs/jobs-sql.ts";
import type * as RunnerQueue from "../runner-queue.ts";
import * as RunnerSql from "../runner-queue-sql.ts";
import * as LinkActor from "./link-actor.ts";
import * as ToldActor from "./told-actor.ts";

/** The tag on a self-hosted runner's own socket; api's take channel has none. */
const PUSH = "push";
/** How often the watch looks at the socket of a runner with something running or held. */
const WATCH_MS = 5 * 60_000;
/**
 * How often it looks while the computer is idle and its owner's Account was last told it's online: a
 * laptop whose lid closed says nothing, and a start that names no computer may be given to it.
 */
const IDLE_WATCH_MS = 15 * 60_000;
/** A socket whose last ping is older than this is silent (githostd pings each minute). */
const STALE_MS = 3 * 60_000;
/** What githostd sends to be answered without waking the object, and the answer. */
const PING = "ping";
const PONG = "pong";
/** githostd closes with this reason when it's shutting down, rather than dropping. */
const SHUTDOWN_REASON = "shutdown";

/** What the queue keeps on each push socket: when it connected, and whether its going is dealt with. */
interface LinkAttachment {
  readonly since: number;
  /** Closed here, or its close heard: its going says nothing more, so a leaving is written once. */
  readonly gone?: true;
}

function sinceOf(ws: WebSocket): number {
  const a = ws.deserializeAttachment() as unknown;
  const since: unknown =
    typeof a === "object" && a !== null ? Reflect.get(a, "since") : undefined;
  return typeof since === "number" ? since : 0;
}

function isGone(ws: WebSocket): boolean {
  return Reflect.get(Object(ws.deserializeAttachment()), "gone") === true;
}

function markGone(ws: WebSocket): void {
  const attachment: LinkAttachment = { since: sinceOf(ws), gone: true };
  ws.serializeAttachment(attachment);
}

/** Close `ws` from here: whoever closes it says what that means for the runner, so its close says nothing. */
function shut(ws: WebSocket, code: number, reason: string): void {
  markGone(ws);
  try {
    ws.close(code, reason);
  } catch {
    // Already closing.
  }
}

/** The runner's open push sockets, newest first; `but` left out (one closing). */
function pushSockets(context: Ctx.Context, but?: WebSocket): WebSocket[] {
  return context.state
    .getWebSockets(PUSH)
    .filter((ws) => ws !== but && ws.readyState === 1)
    .sort((a, b) => sinceOf(b) - sinceOf(a));
}

/** Whether `ws` has pinged (or connected) within STALE_MS of `now`. */
function heard(context: Ctx.Context, ws: WebSocket, now: number): boolean {
  const pinged =
    context.state.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
  return now - Math.max(pinged, sinceOf(ws)) <= STALE_MS;
}

/**
 * The runner's live sockets, newest first: a silent one is closed as it's found, and if that leaves
 * none, the runner has failed (the row says so once).
 */
function liveSockets(context: Ctx.Context, now: number): WebSocket[] {
  const open = pushSockets(context);
  const live = open.filter((ws) => heard(context, ws, now));
  for (const ws of open) if (!live.includes(ws)) shut(ws, 4002, "silent");
  if (open.length > 0 && live.length === 0) leave(context, now, "failed");
  return live;
}

/** Whether the runner is connected and heard from now: online, as placement reads it. */
function online(context: Ctx.Context, now: number = Date.now()): boolean {
  return liveSockets(context, now).length > 0;
}

/** When the runner connected, if it's online; undefined when it isn't. */
function onlineSince(context: Ctx.Context, now: number): number | undefined {
  const newest = liveSockets(context, now)[0];
  return newest === undefined ? undefined : sinceOf(newest);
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
 * runner holds and what's ready. Connecting writes no row of the runner's: only a lease per job, and,
 * when it wasn't connected already, the message that tells its owner's Account (told-actor.ts).
 */
function accept(context: Ctx.Context, server: WebSocket, now: number): void {
  const attachment: LinkAttachment = { since: now };
  context.state.acceptWebSocket(server, [PUSH]);
  server.serializeAttachment(attachment);
  const before = pushSockets(context, server);
  for (const old of before) shut(old, 4001, "replaced");
  const jobs = context.storage.transactionSync(() => {
    if (before.length === 0 && RunnerSql.selectLinkTold(context.sql) !== true)
      ToldActor.queueTold(context, now);
    return JobsOps.push(context, now, true);
  });
  for (const job of jobs) send(server, { kind: "job", job });
}

/**
 * Hand the connected runner what's become its to run, on its newest socket; and say "ready" to api's
 * take channel, if one waits. Nothing when nothing's ready.
 */
function offer(context: Ctx.Context, now: number): void {
  const newest = liveSockets(context, now)[0];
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

/**
 * The last socket went, at `now` and `how`: the row says so (1 W) and the grace starts, at whose end its
 * owner hears; a shutdown is meant, so then it hears now.
 */
function leave(
  context: Ctx.Context,
  now: number,
  how: RunnerQueue.LeftHow,
): void {
  const entity = context.storage.transactionSync(() => {
    const row = RunnerSql.left(context.sql, now, how);
    LinkActor.queueLost(context, now);
    if (how === "shutdown") ToldActor.queueTold(context, now);
    return row;
  });
  if (entity !== undefined) context.entity = entity;
}

/** The runner was removed: it isn't connected from here on, whatever its githostd does. */
function removed(context: Ctx.Context, now: number): void {
  const open = pushSockets(context);
  for (const ws of open) shut(ws, 4003, "removed");
  if (open.length > 0) leave(context, now, "shutdown");
}

/** A socket closed (or errored, or both). If it was the runner's last, it has left. */
function closed(
  context: Ctx.Context,
  ws: WebSocket,
  code: number,
  reason: string,
  now: number,
): void {
  if (!context.state.getTags(ws).includes(PUSH) || isGone(ws)) return;
  markGone(ws);
  if (pushSockets(context, ws).length > 0) return;
  leave(
    context,
    now,
    code === 1000 && reason === SHUTDOWN_REASON ? "shutdown" : "failed",
  );
}

/** Whether its death would leave something stranded: a session running there, or a job it holds. */
function watched(context: Ctx.Context): boolean {
  return JobsSql.holdsAnything(context.sql);
}

/** How often its socket needs looking at, or undefined when its going silent would mislead nobody. */
function watchEvery(context: Ctx.Context): number | undefined {
  if (watched(context)) return WATCH_MS;
  return RunnerSql.selectLinkTold(context.sql) === true
    ? IDLE_WATCH_MS
    : undefined;
}

/**
 * The watch, at each alarm: a silent socket is closed, and if none is left the runner has failed; a
 * job pushed and held past its hold fails, as never answered. The next watch time, or undefined when
 * nothing needs watching (offline, or idle with nobody told it's online).
 */
function watch(context: Ctx.Context, now: number): number | undefined {
  if (liveSockets(context, now).length === 0) return undefined;
  context.storage.transactionSync(() => JobsOps.failDead(context, now, true));
  const every = watchEvery(context);
  return every === undefined ? undefined : now + every;
}

/**
 * When the watch should next run, for the alarm: kept where it was set while that's within the
 * watch's interval, so requests don't keep pushing it out; undefined when nothing's connected or nothing needs watching.
 * Reads no socket's staleness: that's the watch's, and whatever asks whether it's online.
 */
function nextWatch(
  context: Ctx.Context,
  now: number,
  set: number | null,
): number | undefined {
  if (pushSockets(context).length === 0) return undefined;
  const every = watchEvery(context);
  if (every === undefined) return undefined;
  return set !== null && set > now && set <= now + every ? set : now + every;
}

export type { LinkAttachment as Attachment };
export {
  IDLE_WATCH_MS,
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
  onlineSince,
  removed,
  watch,
};
