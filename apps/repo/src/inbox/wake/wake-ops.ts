// Waking an agent whose session isn't listening (the gateway's events/wake.ts). The rule:
//
//   while a settled line is unacked (ready, or leased to a delivery never acked), no channel is open
//   and none closed within WAKE_AFTER_MS, the agent is woken: one message on the wake queue. If
//   nothing listens after it, it's said again with backoff (REWAKE_MS doubling, at most WAKE_TRIES
//   times), and sooner (WAKE_AFTER_MS) when something waits that the last one didn't name: a new
//   author, asker or reason, or a line settled since (a second message from the same person, after
//   a wake its runner refused, wakes it again, however many tries the first had).
//
// It's judged on what waits, not on what just fired, and only an Inbox ever listened to says
// anything: a person's, or an agent's that never opened a channel, has no session to wake. Whether
// a session is asleep, and whether these causes may wake it, is the consumer's to judge (in auth).
// The first listen after a wake was said owes a "took" on the same queue, so the consumer can clear
// the session's "unheard" mark; wake/judge sends it.
//
// A stall (the same judgment, on the same mark): something addressed to the agent has waited untaken
// for STALL_MS though its Inbox has been listened to. The plugin acks a line only once its session
// has taken it in, so a session busy in one long step, or stuck, leaves its lines waiting however
// many times its plugin takes them. The judge says `stall` once for a wait, on the wake queue, with
// when it began and who sent the messages in it; auth judges whether the session runs and tells who
// answers for it. Once nothing waits (or what waits began later), it says the stall is over. Each
// is said only on a change, so a stall costs two messages however long it lasts; an ack, a ring
// and a listen each re-arm the judge.
//
// Interleaving (judge): the one await is the send (two, when a wake and a stall are both due). The wake is marked said before it, and unmarked
// if it fails (only this mark: a listen or a newer wake since leaves theirs).
import * as Inbound from "@githost/lib/inbound";
import type * as Queue from "@githost/lib/queue";
import { isStrs } from "../../tenant/tenant-parse.ts";
import type * as Ctx from "../inbox-context.ts";
import { actorOf, isIdList, parseText, stored } from "../inbox-json.ts";
import { SUCCESSOR, armMark, takeMark } from "../inbox-marks.ts";
import type * as Inbox from "../inbox.ts";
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
    "An agent with work waiting and nothing listening is woken only by this, and one whose session " +
    "stopped taking in what's sent to it is noticed only by this. Scheduled: at the next moment the " +
    "answer can change. A failed send is unmarked and retried by its successor, never thrown.",
  // A wake (or took) and a stall.
  cost: 2,
};

/** A listen within this long means the agent's session is listening. */
const WAKE_AFTER_MS = 60_000;
/** The first re-wake waits this long; each next one twice the last. */
const REWAKE_MS = 60_000;
/** The most wakes said for the same causes before a listen. */
const WAKE_TRIES = 6;
/** The most authors a wake names. */
const WAKE_AUTHORS = 100;
/** The most writers a wake names (who's asking). */
const WAKE_WRITERS = 20;
/** The most waiting lines one judgment reads for their causes. */
const CAUSE_ROWS = 200;
/** The class a cause (settle, asleep, a listen) arms the judgment under. */
const CAUSE_BIT = 1;
/** A failed send tries again after this long. */
const SEND_RETRY_MS = 60_000;
/**
 * Something addressed to the agent waiting untaken this long is a stall. A line the plugin holds for
 * a turn waits about a minute at most; past a few, the session isn't taking steps.
 */
const STALL_MS = 5 * 60_000;
/** The most senders of waiting messages a stall names: each may be told. */
const STALL_SENDERS = Inbound.STALL_SENDERS;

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

/**
 * What waits unacked, but for what was only sent: who caused it (actors and changers, ≤
 * WAKE_AUTHORS, without the agent's maker where they may have left its organization), who of them asked it to look now, and its reasons.
 */
function waiting(context: Ctx.Context): {
  readonly authors: number[];
  readonly writers: number[];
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
  const writers = new Set<number>();
  const maker = ChainSql.makerOf(ChainSql.select(context.sql));
  for (const r of rows) {
    const add = (id: number): void => {
      if (r.makerOut === 0 || id !== maker) authors.add(id);
    };
    const actor = stored(r.actor, actorOf);
    if (actor !== undefined) add(actor.accountId);
    const asked = parseText(r.askers);
    if (isIdList(asked)) for (const id of asked) writers.add(id);
    const by = parseText(r.by);
    if (isIdList(by)) for (const id of by) add(id);
  }
  return {
    authors: [...authors].slice(0, WAKE_AUTHORS),
    writers: [...writers].slice(0, WAKE_WRITERS),
    reasons: [...new Set(rows.map((r) => r.reason))].toSorted(),
    newest: rows.reduce((n, r) => Math.max(n, r.newestAt), 0),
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
  readonly writers: readonly number[];
  readonly reasons: readonly string[];
  readonly newest: number;
}): string[] => [
  ...w.authors.map((a) => "a:" + String(a)),
  ...w.writers.map((a) => "w:" + String(a)),
  ...w.reasons.map((r) => "r:" + r),
  NEWEST + String(w.newest),
];

const saidOf = (text: string | null): string[] => {
  const v = text === null ? [] : parseText(text);
  return isStrs(v) ? [...v] : [];
};

type Judgment =
  | { readonly kind: "took"; readonly message: Inbox.WakeMessage }
  | {
      readonly kind: "wake";
      readonly message: Inbox.WakeMessage;
      readonly before: WakeSql.WakeRow;
      readonly next: number | undefined;
    }
  | { readonly kind: "none"; readonly next: number | undefined };

/** The rule, DO-local. A wake to send is marked said here. */
function check(context: Ctx.Context, listening: boolean, at: number): Judgment {
  const sql = context.sql;
  const row = WakeSql.select(sql);
  const agentId = context.entity.accountId;
  if (row !== undefined && row.tookPending !== 0) {
    WakeSql.setTookPending(sql, false);
    return { kind: "took", message: { kind: "took", agentId, at } };
  }
  // Never listened to: no session to wake.
  if (row === undefined || row.tookAt === null)
    return { kind: "none", next: undefined };
  const w = waiting(context);
  if (w.reasons.length === 0) return { kind: "none", next: undefined };
  // A channel is open: judged again in a while, in case it belongs to a session that's gone.
  if (listening) return { kind: "none", next: at + WAKE_AFTER_MS };
  const quiet = row.tookAt + WAKE_AFTER_MS;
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
      writers: w.writers,
      reasons: w.reasons,
      at,
    },
    before: row,
    next: tries < WAKE_TRIES ? at + REWAKE_MS * 2 ** (tries - 1) : undefined,
  };
}

type Stall = {
  /** The stall to say, marked said; undefined when nothing changed. */
  readonly say: Extract<Inbox.WakeMessage, { kind: "stall" }> | undefined;
  /** What was said before it, to put back if the send fails. */
  readonly before: { readonly since: number | null; readonly senders: string };
  readonly next: number | undefined;
};

/** Stored actors (JSON), as ActorRefs; those that don't read are left out. */
function actorsOf(text: string): Inbox.ActorRef[] {
  const v = parseText(text);
  return (Array.isArray(v) ? v : []).flatMap((a) => {
    const actor = actorOf(a);
    return actor === undefined ? [] : [actor];
  });
}

/** The stall rule, DO-local. A stall (or its end) to send is marked said here. */
function checkStall(context: Ctx.Context, at: number): Stall {
  const sql = context.sql;
  const row = WakeSql.select(sql);
  // Never listened to: no session to stall.
  if (row === undefined || row.tookAt === null)
    return {
      say: undefined,
      before: { since: null, senders: "[]" },
      next: undefined,
    };
  const before = { since: row.stallSince, senders: row.stallSenders };
  const oldest = SlotsSql.oldestWaiting(
    sql,
    STALL_SENDERS,
    ChainSql.selectScope(sql),
    at,
  );
  // Before the session last slept, nothing was there to take it in: the wait counts from then.
  const from =
    oldest === undefined
      ? undefined
      : Math.max(oldest.since, row.awakeFrom ?? 0);
  const due = from === undefined ? undefined : from + STALL_MS;
  // Stalled now, on the wait that began at `from`; undefined when not (yet).
  const since =
    from !== undefined && due !== undefined && at >= due ? from : undefined;
  const next = since === undefined ? due : undefined;
  if ((since ?? null) === before.since) return { say: undefined, before, next };
  // Over: those it named hear so. Begun: the senders of what waits now.
  const senders =
    since === undefined || oldest === undefined
      ? row.stallSenders
      : oldest.senders;
  WakeSql.sayStall(
    sql,
    {
      since: since ?? null,
      senders: since === undefined ? "[]" : senders,
    },
    before.since,
  );
  return {
    say: {
      kind: "stall",
      agentId: context.entity.accountId,
      since: since ?? null,
      senders: actorsOf(senders),
      at,
    },
    before,
    next,
  };
}

/** Send a stall marked said; on failure, unmark it and say when to try again. */
async function sendStall(
  context: Ctx.Context,
  s: Stall,
  at: number,
): Promise<number | undefined> {
  if (s.say === undefined) return s.next;
  try {
    await context.ports.wake.send(s.say);
    return s.next;
  } catch (error) {
    console.warn("inbox wake: the stall send failed", error);
    const said = s.say.since;
    context.storage.transactionSync(() =>
      WakeSql.sayStall(context.sql, s.before, said),
    );
    return at + SEND_RETRY_MS;
  }
}

const earliest = (
  a: number | undefined,
  b: number | undefined,
): number | undefined =>
  a === undefined ? b : b === undefined ? a : Math.min(a, b);

async function judge(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: JudgeMessage,
): Promise<void> {
  const context = access.context;
  const { sql, storage } = context;
  const at = context.ports.now();
  const listening = context.state.getWebSockets().length > 0;
  const judged = storage.transactionSync(() => {
    const go = takeMark(sql, WakeSql.JUDGE_MARK, message.bit, at, message);
    return go === "run"
      ? { j: check(context, listening, at), stall: checkStall(context, at) }
      : undefined;
  });
  if (judged === undefined) return;
  const { j, stall } = judged;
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
  next = earliest(next, await sendStall(context, stall, at));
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

/** The last channel closed: judged once the quiet minute has passed. In a transaction. */
function stopListening(context: Ctx.Context, at: number): void {
  if (WakeSql.select(context.sql) === undefined) return;
  WakeSql.stoppedListening(context.sql, at);
  armJudge(context, at + WAKE_AFTER_MS);
}

/** Lines were acked: a stall said may be over, so it's judged now. In a transaction. */
function acked(context: Ctx.Context, at: number): void {
  if ((WakeSql.select(context.sql)?.stallSince ?? null) !== null)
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
  STALL_MS,
  WAKE_AFTER_MS,
  acked,
  armJudge as arm,
  asleep,
  judge,
  judgePolicy,
  listen,
  stopListening,
};
