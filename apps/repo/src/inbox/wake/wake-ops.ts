// Waking an agent whose session isn't listening (the gateway's events/wake.ts; MECHANISMS.md §6,
// "How delivery costs nothing while idle"). The rule:
//
//   while a settled line ready for the agent (a reason github-shapes' READY_FOR_YOU names, or a
//   comment whose writer asked it to look now) is unacked (ready, or leased to a delivery never
//   acked) and no channel is open, the agent is woken: one message on the wake queue. If nothing
//   listens after it, it's said again with backoff (REWAKE_MS doubling, at most WAKE_TRIES times),
//   and sooner (WAKE_AFTER_MS) when something waits that the last one didn't name: a new author,
//   asker or reason, or a line settled since (a second message from the same person, after a wake
//   its runner refused, wakes it again, however many tries the first had).
//
// Listening is an open channel (ctx.getWebSockets()), never a row: a listen and its close write
// nothing unless they change something (the first listen ever, the first after the session slept or
// after a wake was said). So the judgment is armed by what can change its answer, one coalesced
// message per Inbox: a line settling with no channel open, the last channel closing with something
// waiting, the session sleeping, a listen that owes a "took". A client that long-polls closes its
// channel between polls, so within LISTEN_GAP_MS of a close (held in memory, never a row) the
// judgment waits for the next poll, except once the session is known asleep (auth's /asleep).
//
// It's judged on what waits, not on what just fired, and only an Inbox ever listened to says
// anything: a person's, or an agent's that never opened a channel, has no session to wake. Whether
// a session is asleep, and whether these causes may wake it, is the consumer's to judge (in auth).
// The first listen after a wake was said owes a "took" on the same queue, so the consumer can clear
// the session's "unheard" mark; wake/judge sends it.
//
// Interleaving (judge): the one await is the send. The wake is marked said before it, and unmarked
// if it fails (only this mark: a listen or a newer wake since leaves theirs).
import type * as Queue from "@githost/lib/queue";
import { isStrs } from "../../tenant/tenant-parse.ts";
import type * as Ctx from "../inbox-context.ts";
import {
  actorOf,
  isIdList,
  netChangeOf,
  parseText,
  stored,
  subjectOf,
} from "../inbox-json.ts";
import {
  TRIGGER_TITLE,
  WAKE_TRIGGERS,
  type WakeTrigger,
} from "@githost/lib/inbound";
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
    "An agent with work waiting and nothing listening is woken only by this. Scheduled: at the next " +
    "moment the answer can change. A failed send is unmarked and retried by its successor, never thrown.",
  cost: 1,
};

/** A wake with new causes comes at least this long after the last. */
const WAKE_AFTER_MS = 60_000;
/**
 * How long after a channel's close (or a take) the agent may still be between polls: what waits is
 * judged once it has passed. A long-poll's next poll opens within a second or two, a take without a
 * wait may come less often. A session known asleep (auth's /asleep) doesn't wait for it.
 */
const LISTEN_GAP_MS = 60_000;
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
/** The class a cause (settle, a close, asleep, a listen) arms the judgment under. */
const CAUSE_BIT = 1;
/** A failed send tries again after this long. */
const SEND_RETRY_MS = 60_000;

/** Judge at `at` (a settle, the last close, the session asleep, a listen owing a took). In a transaction. */
function armJudge(context: Ctx.Context, at: number): void {
  armMark(
    context.sql,
    WakeSql.JUDGE_MARK,
    at,
    CAUSE_BIT,
    judgeMessage(CAUSE_BIT),
  );
}

/** GitHub's event for what was written, by its kind. */
const WROTE_EVENT: Readonly<Record<Inbox.WroteWhat, string>> = {
  comment: "issue_comment",
  review: "pull_request_review",
  review_comment: "pull_request_review_comment",
};

/**
 * What one waiting line says woke the agent, as one author's trigger: the newest thing they wrote on
 * it, or, with nothing written (an assignment, a request), the line itself by its actor.
 */
function triggersOf(r: SlotsSql.WaitingRow): WakeTrigger[] {
  const subject = stored(r.subject, subjectOf);
  if (r.repoId === null || subject === undefined) return [];
  const base = {
    repoId: r.repoId,
    number: subject.number ?? null,
    path: subject.path ?? null,
    title: subject.title.slice(0, TRIGGER_TITLE),
    reason: r.reason,
  };
  const items = stored(r.change, netChangeOf)?.items ?? [];
  const wrote = items.flatMap((c) => (c.kind === "wrote" ? [c] : []));
  if (wrote.length > 0)
    return wrote.map((w) => ({
      event: WROTE_EVENT[w.what],
      actorId: w.by,
      subject: { ...base, comment: { id: w.id, kind: w.what } },
      at: w.at,
    }));
  const actor = stored(r.actor, actorOf);
  if (actor === undefined) return [];
  return [
    {
      event: subject.type === "PullRequest" ? "pull_request" : "issues",
      actorId: actor.accountId,
      subject: { ...base, comment: null },
      at: r.newestAt,
    },
  ];
}

/**
 * What waits unacked, but for what was only sent: who caused it (actors and changers, ≤
 * WAKE_AUTHORS, without the agent's maker where they may have left its organization), who of them
 * asked it to look now, its reasons, and each author's newest item (≤ WAKE_TRIGGERS, newest first).
 */
function waiting(context: Ctx.Context): {
  readonly authors: number[];
  readonly writers: number[];
  readonly reasons: string[];
  readonly triggers: WakeTrigger[];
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
  const newestBy = new Map<number, WakeTrigger>();
  const maker = ChainSql.makerOf(ChainSql.select(context.sql));
  for (const r of rows) {
    const cause = (id: number): boolean => r.makerOut === 0 || id !== maker;
    const add = (id: number): void => {
      if (cause(id)) authors.add(id);
    };
    const actor = stored(r.actor, actorOf);
    if (actor !== undefined) add(actor.accountId);
    const asked = parseText(r.askers);
    if (isIdList(asked)) for (const id of asked) writers.add(id);
    const by = parseText(r.by);
    if (isIdList(by)) for (const id of by) add(id);
    for (const t of triggersOf(r)) {
      if (!cause(t.actorId)) continue;
      const was = newestBy.get(t.actorId);
      if (was === undefined || t.at > was.at) newestBy.set(t.actorId, t);
    }
  }
  return {
    authors: [...authors].slice(0, WAKE_AUTHORS),
    writers: [...writers].slice(0, WAKE_WRITERS),
    reasons: [...new Set(rows.map((r) => r.reason))].toSorted(),
    triggers: [...newestBy.values()]
      .toSorted((a, b) => b.at - a.at)
      .slice(0, WAKE_TRIGGERS),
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
  // A channel is open: the session is there to hear it, and the channel's close judges again.
  if (listening) return { kind: "none", next: undefined };
  const w = waiting(context);
  if (w.reasons.length === 0) return { kind: "none", next: undefined };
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
      triggers: w.triggers,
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

/**
 * The agent listens (a channel opened, or a take): writes only what changes (WakeSql.listenChanges),
 * and a "took" owed is judged now. In a transaction.
 */
function listen(context: Ctx.Context, at: number): void {
  const row = WakeSql.select(context.sql);
  if (!WakeSql.listenChanges(row)) return;
  if (WakeSql.listened(context.sql, at, row)) armJudge(context, at);
}

/** Whether a line that may wake the agent waits unacked: one row of the partial index, at most. */
function anyWaiting(context: Ctx.Context): boolean {
  return (
    SlotsSql.waiting(context.sql, 1, ChainSql.selectScope(context.sql))
      .length > 0
  );
}

/**
 * The last channel closed: if something that may wake the agent waits, it's judged once a next poll
 * has had time to open. Nothing waiting, nothing written. In a transaction.
 */
function stopListening(context: Ctx.Context, at: number): void {
  context.channelClosedAt = at;
  const row = WakeSql.select(context.sql);
  if (row === undefined || row.tookAt === null) return;
  if (anyWaiting(context)) armJudge(context, at + LISTEN_GAP_MS);
}

/**
 * A settle turn fired or folded lines (slots settle): with a channel open, it's offered there and
 * the channel's close judges. With none, judged now, or, when one closed within LISTEN_GAP_MS (a
 * long-poll between polls), once the next poll has had time to open. A session known asleep is
 * judged now. In a transaction.
 */
function settled(context: Ctx.Context, at: number, listening: boolean): void {
  if (listening) return;
  const row = WakeSql.select(context.sql);
  if (row === undefined || row.tookAt === null || !anyWaiting(context)) return;
  const closed = context.channelClosedAt;
  armJudge(
    context,
    row.asleep !== 0 || closed === undefined
      ? at
      : Math.max(at, closed + LISTEN_GAP_MS),
  );
}

/** The session slept: its leases are offered again, and what waits is judged now. In a transaction. */
function asleep(context: Ctx.Context, at: number): void {
  SlotsSql.releaseLeases(context.sql);
  WakeSql.slept(context.sql);
  armJudge(context, at);
}

export type { JudgeMessage };
export {
  LISTEN_GAP_MS,
  WAKE_AFTER_MS,
  asleep,
  judge,
  judgePolicy,
  listen,
  settled,
  stopListening,
};
