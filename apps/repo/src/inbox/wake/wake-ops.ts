// Waking an agent whose session isn't listening (the gateway's events/wake.ts). The rule:
//
//   while a settled line ready for the agent (a reason github-shapes' READY_FOR_YOU names, or a
//   comment that asks it to look now) is unacked (ready, or leased to a delivery never acked), no
//   channel is open and none closed within WAKE_AFTER_MS, the agent is woken, whoever caused the
//   line: one message on the wake queue. Its own act alone is no news to it, unless it's its message
//   to itself or the answer to its watch. If nothing listens after a wake, it's said again with
//   backoff (REWAKE_MS doubling, at most WAKE_TRIES times), and sooner (WAKE_AFTER_MS) when something
//   waits that the last one didn't name: a new author or reason, or a line settled since (a second
//   message from the same person, after a wake its runner refused, wakes it again, however many tries
//   the first had).
//
// A line only others asked for (slots-ops.ts onlyOthers) is no cause until a budget is known to cover
// the agent: auth is asked once (a "cover" message on the same queue), whether or not it listens, and
// lets the lines in (letIn) when one does. Until then they wait for a turn something else starts.
//
// It's judged on what waits, not on what just fired, and only an Inbox ever listened to says
// anything: a person's, or an agent's that never opened a channel, has no session to wake. Whether
// a session is asleep, and has a budget left to wake on, is the consumer's to judge (in auth).
// The first listen after a wake was said owes a "took" on the same queue, so the consumer can clear
// the session's "unheard" mark; wake/judge sends it.
//
// Waiting or not, once nothing has listened for GONE_AFTER_MS auth is told once ("gone"): a session on
// a person's own machine has no runner to say it ended, so this is how githost knows the machine went
// away. The listen after it owes a "took" too. A session its runner put to sleep tells nothing here.
//
// Interleaving (judge): the one await is the send. The wake is marked said before it, and unmarked
// if it fails (only this mark: a listen or a newer wake since leaves theirs).
import type * as Queue from "@githost/lib/queue";
import { isStrs } from "../../tenant/tenant-parse.ts";
import type * as Ctx from "../inbox-context.ts";
import * as Inbound from "@githost/lib/inbound";
import {
  actorOf,
  isIdList,
  parseText,
  stored,
  subjectOf,
  wroteOf,
} from "../inbox-json.ts";
import { SUCCESSOR, armMark, takeMark } from "../inbox-marks.ts";
import type * as Inbox from "../inbox.ts";
import * as AsksSql from "../asks/asks-sql.ts";
import * as ChainSql from "../chain/chain-sql.ts";
import * as SlotsSql from "../slots/slots-sql.ts";
import * as WakeSql from "./wake-sql.ts";

/** wake/judge: judge (and send) a wake, or send an owed "took". Must not be lost; 1 subrequest. */
interface JudgeMessage {
  readonly type: "wake/judge";
  readonly bit: number;
}

const judgeMessage = (bit: number): JudgeMessage => ({
  type: "wake/judge",
  bit,
});

const judgePolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  why:
    "An agent with work waiting and nothing listening is woken only by this. Scheduled: at the next " +
    "moment the answer can change. A failed send is unmarked and retried by its successor, never thrown.",
  cost: 1,
  rows: { read: 120, written: 17 },
};

/** A listen within this long means the agent's session is listening. */
const WAKE_AFTER_MS = 60_000;
/** Nothing listening for this long: the agent's session is gone, or its machine is. */
const GONE_AFTER_MS = 5 * 60_000;
/** The first re-wake waits this long; each next one twice the last. */
const REWAKE_MS = 60_000;
/** The most wakes said for the same causes before a listen. */
const WAKE_TRIES = 6;
/** The most authors a wake names. */
const WAKE_AUTHORS = 100;
/** The most waiting lines one judgment reads for their causes. */
const CAUSE_ROWS = 200;
/** The class a cause (settle, asleep, a listen) arms the judgment under. */
const CAUSE_BIT = 1;
/** A failed send tries again after this long. */
const SEND_RETRY_MS = 60_000;

/** Judge at `at` (settle's turn, the session asleep, a listen begun or ended). In a transaction. */
function armJudge(context: Ctx.Context, at: number): void {
  armMark(
    context.sql,
    WakeSql.JUDGE_MARK,
    at,
    CAUSE_BIT,
    judgeMessage(CAUSE_BIT),
  );
}

/** Who caused a waiting line: its actor, and everyone whose change is in it. Empty: no one. */
function causesOf(r: SlotsSql.WaitingRow): readonly number[] {
  const actor = stored(r.actor, actorOf);
  const by = parseText(r.by);
  return [
    ...(actor === undefined ? [] : [actor.accountId]),
    ...(isIdList(by) ? by : []),
  ];
}

/**
 * Whether a line is news to the agent: anything but its own act alone. Its message to itself is for
 * its next session, and it asked to hear its watch's answer, whoever did the thing.
 */
const isNews = (
  reason: string,
  causes: readonly number[],
  agentId: number,
): boolean =>
  reason === "message" ||
  reason === "watch_done" ||
  causes.length === 0 ||
  causes.some((id) => id !== agentId);

/**
 * What `by` wrote on a waiting line's issue or pull request that the agent hasn't heard: the latest
 * that mentions someone, else the latest. Undefined when the line holds none of theirs (an
 * assignment, a message, a bare approval).
 */
function writtenBy(
  r: SlotsSql.WaitingRow,
  by: number,
): Inbound.WakeFrom | undefined {
  const number = subjectOf(parseText(r.subject))?.number;
  if (r.repoId === null || number === undefined) return undefined;
  const seen = SlotsSql.heldOf(r.seen);
  const wrote = Object.entries(SlotsSql.heldOf(r.now))
    .flatMap(([k, [value]]) => {
      const w = seen[k]?.[0] === value ? undefined : wroteOf(k, value);
      return w?.by === by ? [w] : [];
    })
    .toSorted((a, b) => b.at - a.at);
  const last = wrote.find((w) => w.passages.length > 0) ?? wrote[0];
  return last === undefined
    ? undefined
    : { by, repoId: r.repoId, number, what: last.what, id: last.id };
}

const askedIn = (v: unknown): Inbound.WakeAsked | undefined =>
  Inbound.isWakeAsked(v) ? v : undefined;

/** What waits unacked, but for what was only sent: who caused it (≤ WAKE_AUTHORS), and its reasons. */
function waiting(context: Ctx.Context): {
  readonly authors: number[];
  /**
   * What set the wake off: on the waiting line whose event is newest, what its first cause but the
   * agent itself wrote there. That cause leads `authors`, so the session names who wrote it.
   */
  readonly from: Inbound.WakeFrom | undefined;
  /** The newest of it that its owner or someone in its chain addressed to it. */
  readonly asked: Inbound.WakeAsked | undefined;
  readonly reasons: string[];
  /** When the newest waiting line's event happened. */
  readonly newest: number;
} {
  const rows = SlotsSql.waiting(
    context.sql,
    CAUSE_ROWS,
    ChainSql.selectScope(context.sql),
  );
  const authors = new Set<number>();
  const reasons = new Set<string>();
  const self = context.entity.accountId;
  // The newest line someone other than the agent caused: what set the wake off, not the oldest of
  // what was still unheard when it did.
  let latest: { row: SlotsSql.WaitingRow; by: number } | undefined;
  let asked: Inbound.WakeAsked | undefined;
  let newest = 0;
  for (const r of rows) {
    const causes = causesOf(r);
    if (!isNews(r.reason, causes, self)) continue;
    for (const id of causes) authors.add(id);
    const by = causes.find((id) => id !== self);
    if (
      by !== undefined &&
      (latest === undefined || r.newestAt > latest.row.newestAt)
    )
      latest = { row: r, by };
    const a = stored(r.asked, askedIn);
    if (a !== undefined && (asked === undefined || a.at > asked.at)) asked = a;
    reasons.add(r.reason);
    newest = Math.max(newest, r.newestAt);
  }
  const from =
    latest === undefined ? undefined : writtenBy(latest.row, latest.by);
  const led =
    latest === undefined
      ? [...authors]
      : [latest.by, ...[...authors].filter((a) => a !== latest.by)];
  return {
    authors: led.slice(0, WAKE_AUTHORS),
    from,
    asked,
    reasons: [...reasons].toSorted(),
    newest,
  };
}

const NEWEST = "n:";

/** A said key's time: its digits, or 0 for one that isn't a time. */
const timeOf = (k: string): number => {
  const t = Number(k.slice(NEWEST.length));
  return Number.isFinite(t) ? t : 0;
};

/** The newest event time a wake has named, from what it said; 0 if none. */
const newestSaid = (said: readonly string[]): number =>
  said.reduce((n, k) => (k.startsWith(NEWEST) ? Math.max(n, timeOf(k)) : n), 0);

const keysOf = (w: {
  readonly authors: readonly number[];
  readonly reasons: readonly string[];
  readonly newest: number;
}): string[] => [
  ...w.authors.map((a) => "a:" + String(a)),
  ...w.reasons.map((r) => "r:" + r),
  NEWEST + String(w.newest),
];

const saidOf = (text: string | null): string[] => {
  const v = text === null ? [] : parseText(text);
  return isStrs(v) ? [...v] : [];
};

type Judgment =
  | { readonly kind: "took" | "gone"; readonly message: Inbox.WakeMessage }
  | { readonly kind: "cover"; readonly message: Inbox.WakeMessage }
  | {
      readonly kind: "wake";
      readonly message: Inbox.WakeMessage;
      readonly before: WakeSql.WakeRow;
      readonly next: number | undefined;
    }
  | { readonly kind: "none"; readonly next: number | undefined };

/** The rule, DO-local: a took owed, then whether it's gone, then a wake. What's sent is marked here. */
function check(context: Ctx.Context, listening: boolean, at: number): Judgment {
  const sql = context.sql;
  const row = WakeSql.select(sql);
  const agentId = context.entity.accountId;
  if (row !== undefined && row.tookPending !== 0) {
    WakeSql.setTookPending(sql, false);
    return { kind: "took", message: { kind: "took", agentId, at } };
  }
  // Never listened to: no session to wake, and none to miss.
  if (row === undefined || row.tookAt === null)
    return { kind: "none", next: undefined };
  const goneAt =
    listening || row.goneAt !== null ? undefined : row.tookAt + GONE_AFTER_MS;
  if (goneAt !== undefined && at >= goneAt) {
    WakeSql.setGone(sql, at);
    return { kind: "gone", message: { kind: "gone", agentId, at } };
  }
  if (SlotsSql.askOutside(sql, ChainSql.selectScope(sql)))
    return { kind: "cover", message: { kind: "cover", agentId, at } };
  const j = checkWake(context, row, row.tookAt, listening, at);
  return goneAt === undefined
    ? j
    : { ...j, next: Math.min(j.next ?? goneAt, goneAt) };
}

/** Whether what waits wakes it. A wake to send is marked said here. */
function checkWake(
  context: Ctx.Context,
  row: WakeSql.WakeRow,
  tookAt: number,
  listening: boolean,
  at: number,
): Extract<Judgment, { kind: "wake" | "none" }> {
  const sql = context.sql;
  const agentId = context.entity.accountId;
  const w = waiting(context);
  if (w.reasons.length === 0) return { kind: "none", next: undefined };
  // A channel is open: judged again in a while, in case it belongs to a session that's gone.
  if (listening) return { kind: "none", next: at + WAKE_AFTER_MS };
  const quiet = tookAt + WAKE_AFTER_MS;
  if (at < quiet) return { kind: "none", next: quiet };
  const said = saidOf(row.said);
  if (row.sentAt !== null) {
    const known = new Set(said);
    // A later event is new; a line acked since (the newest going back) isn't.
    const fresh =
      keysOf(w).some((k) => !k.startsWith(NEWEST) && !known.has(k)) ||
      w.newest > newestSaid(said);
    const again =
      row.tries < WAKE_TRIES
        ? row.sentAt + REWAKE_MS * 2 ** Math.max(row.tries - 1, 0)
        : Infinity;
    const soonest = fresh ? row.sentAt + WAKE_AFTER_MS : Infinity;
    const due = Math.min(again, soonest);
    if (due === Infinity) return { kind: "none", next: undefined };
    if (at < due) return { kind: "none", next: due };
  }
  const tries = row.tries + 1;
  // Only the newest line's time is kept: one key, however many lines have come.
  const kept = said.filter((k) => !k.startsWith(NEWEST));
  const newest = Math.max(w.newest, newestSaid(said));
  WakeSql.sayWake(sql, at, tries, [
    ...new Set([...kept, ...keysOf({ ...w, newest })]),
  ]);
  return {
    kind: "wake",
    message: {
      kind: "wake",
      agentId,
      authors: w.authors,
      ...(w.from === undefined ? {} : { from: w.from }),
      ...(w.asked === undefined ? {} : { asked: w.asked }),
      reasons: w.reasons,
      at,
    },
    before: row,
    next: tries < WAKE_TRIES ? at + REWAKE_MS * 2 ** (tries - 1) : undefined,
  };
}

async function judge(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: JudgeMessage,
): Promise<void> {
  const context = access.context;
  const { sql, storage } = context;
  const at = context.ports.now();
  // Only an open channel listens: one closing is still listed until its close is handled (and
  // after), and counting it put the wake off a minute.
  const listening = context.state
    .getWebSockets()
    .some((s) => s.readyState === WebSocket.OPEN);
  const j = storage.transactionSync(() => {
    const go = takeMark(sql, WakeSql.JUDGE_MARK, message.bit, at, message);
    return go === "run" ? check(context, listening, at) : undefined;
  });
  if (j === undefined) return;
  let next: number | undefined;
  switch (j.kind) {
    case "none":
      next = j.next;
      break;
    case "took":
      try {
        await context.ports.wake.send(j.message);
        // The wake rule is judged next, at once (a send a message).
        next = at;
      } catch (error) {
        console.warn("inbox wake: the took send failed", error);
        WakeSql.setTookPending(sql, true);
        next = at + SEND_RETRY_MS;
      }
      break;
    case "gone":
      try {
        await context.ports.wake.send(j.message);
        // What waits is judged next, at once (a send a message).
        next = at;
      } catch (error) {
        console.warn("inbox wake: the gone send failed", error);
        WakeSql.unsayGone(sql, at);
        next = at + SEND_RETRY_MS;
      }
      break;
    case "cover":
      try {
        await context.ports.wake.send(j.message);
        next = at;
      } catch (error) {
        console.warn("inbox wake: the cover send failed", error);
        AsksSql.unask(sql);
        next = at + SEND_RETRY_MS;
      }
      break;
    case "wake":
      try {
        await context.ports.wake.send(j.message);
        next = j.next;
      } catch (error) {
        console.warn("inbox wake: the wake send failed", error);
        storage.transactionSync(() => WakeSql.unsayWake(sql, at, j.before));
        next = at + SEND_RETRY_MS;
      }
      break;
  }
  if (next !== undefined) {
    const when = next;
    storage.transactionSync(() =>
      armMark(
        sql,
        WakeSql.JUDGE_MARK,
        when,
        SUCCESSOR,
        judgeMessage(SUCCESSOR),
      ),
    );
  }
}

/** A channel opened: the agent listens. A "took" may be owed; judged now. In a transaction. */
function listen(context: Ctx.Context, at: number): void {
  WakeSql.listened(context.sql, at);
  armJudge(context, at);
}

/** The last channel closed: judged once the quiet minute has passed, and for being gone after that. In a transaction. */
function stopListening(context: Ctx.Context, at: number): void {
  if (WakeSql.select(context.sql) === undefined) return;
  WakeSql.stoppedListening(context.sql, at);
  armJudge(context, at + WAKE_AFTER_MS);
}

/** A budget covers the agent: what only others asked for wakes it too, judged now. In a transaction. */
function letIn(context: Ctx.Context, at: number): void {
  AsksSql.letIn(context.sql);
  armJudge(context, at);
}

/** The session slept: its leases are offered again, and what waits is judged now. In a transaction. */
function asleep(context: Ctx.Context, at: number): void {
  SlotsSql.releaseLeases(context.sql);
  WakeSql.slept(context.sql, at, WAKE_AFTER_MS);
  armJudge(context, at);
}

export type { JudgeMessage };
export {
  GONE_AFTER_MS,
  WAKE_AFTER_MS,
  armJudge as arm,
  asleep,
  judge,
  judgePolicy,
  letIn,
  listen,
  stopListening,
};
