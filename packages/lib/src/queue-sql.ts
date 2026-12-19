// A Domain's actor queue: its DO SQL (the owner's backend-sql), and what the object holds of it in
// memory (MECHANISMS.md §0, rule 6).
//
// One row waits per message, its type and payload: the table's key. A trigger while one like it
// waits joins it and writes nothing, unless it moves it earlier, raises its priority, or (enqueue)
// asks for a later time than it will run by. A trigger while one like it runs is held in memory and
// written when the run ends: the message runs again. If the invocation dies first, the row runs
// again anyway, which covers a trigger for now; one for later is put on the row at once (keepLater).
// The alarm is the queue's only consumer
// (backend-actor), so a claim is in memory and writes nothing; a message costs its insert and its
// delete, two rows each (the table and actor_queue_due), and attempts are written only on failure.
//
// Every statement is synchronous, so a producer enqueues inside the transaction of the change that
// causes the work.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import migration0001 from "../migrations/actor/0001-queue.sql";
import migration0002 from "../migrations/actor/0002-lanes.sql";
import migration0003 from "../migrations/actor/0003-coalesced.sql";
import type { Migration } from "./migrate.ts";
import type * as Queue from "./queue.ts";
import { PRIORITIES } from "./queue.ts";

const queueMigrations: readonly Migration[] = [
  { aspect: "actor", version: 1, name: "queue", sql: migration0001 },
  { aspect: "actor", version: 2, name: "lanes", sql: migration0002 },
  { aspect: "actor", version: 3, name: "coalesced", sql: migration0003 },
];

const COLUMNS =
  "type, payload, messageId, priority, scheduled, latest, attempts, heldUntil, lane";

/** A queue row as stored. */
interface QueueRow {
  readonly type: string;
  readonly payload: string;
  readonly messageId: number;
  readonly priority: number;
  readonly scheduled: number;
  readonly latest: number | null;
  readonly attempts: number;
  readonly heldUntil: number | null;
  readonly lane: string;
}

type QueueRowRecord = QueueRow & Record<string, SqlStorageValue>;

/** What triggers asked of a message while it ran: it runs again, by these. */
interface QueueRerun {
  readonly scheduled: number;
  readonly latest: number;
  readonly priority: Queue.Priority;
  /** A replace set its time: the later time the run had kept goes, as a replace's does on a row. */
  readonly replaced: boolean;
}

/** The message the drain is running: claimed in memory, and what's asked of it meanwhile. */
interface QueueRunning {
  readonly type: string;
  readonly key: string;
  rerun: QueueRerun | undefined;
}

/**
 * What an object holds of its queue in memory, for as long as it's awake. Lost on eviction, and
 * none of it is needed to be right: the rows are the queue, and a wake reads what it needs again.
 */
interface QueueMemory {
  running: QueueRunning | undefined;
  /** A drain is running: it arms the alarm when it ends, and a request leaves the alarm alone. */
  draining: boolean;
  /** When the queue next has something due, as known: null when empty, undefined when not known. */
  next: number | null | undefined;
  /** The alarm as stored, as known: undefined until read this wake. */
  armed: number | null | undefined;
  /**
   * Each lane held (a message of it failed, and waits out its backoff), to when: undefined until read
   * this wake, and again after a hold is set or lifted.
   */
  held: Map<string, number> | undefined;
  /** The last messageId given. */
  seq: number;
}

// Keyed by the object's SqlStorage: an isolate holds many objects, each with its own.
let memories = new WeakMap<SqlStorage, QueueMemory>();

/** This object's queue memory (made at its first use in a wake). */
function queueMemory(sql: SqlStorage): QueueMemory {
  let memory = memories.get(sql);
  if (memory === undefined) {
    memory = {
      running: undefined,
      draining: false,
      next: undefined,
      armed: undefined,
      held: undefined,
      seq: 0,
    };
    memories.set(sql, memory);
  }
  return memory;
}

/**
 * Forget what's held in memory: for an object whose storage was deleted whole (its alarm with it),
 * which otherwise would believe its alarm still set.
 */
function forgetQueueMemory(sql: SqlStorage): void {
  memories.delete(sql);
}

/**
 * Forget every object's queue memory in this isolate: for a test pool that puts each test's storage
 * back under objects that stay alive (vitest-pool-workers' isolated storage), which nothing in
 * production does. Never called by a Worker.
 */
function forgetAllQueueMemory(): void {
  memories = new WeakMap<SqlStorage, QueueMemory>();
}

/**
 * A messageId: enqueue order, from the clock, so it climbs across wakes with nothing read. A
 * thousand a millisecond before it runs ahead of the clock, and then it still climbs.
 */
function nextMessageId(memory: QueueMemory, now: number): number {
  memory.seq = Math.max(memory.seq + 1, now * 1000);
  return memory.seq;
}

/** Whether `ref` is the message the drain is running. */
function isRunning(memory: QueueMemory, type: string, key: string): boolean {
  return memory.running?.type === type && memory.running.key === key;
}

/** A trigger for the running message: it runs again, by the earliest asked and the latest. */
function askRerun(memory: QueueMemory, ask: QueueRerun): void {
  const running = memory.running;
  if (running === undefined) return;
  const was = running.rerun;
  running.rerun =
    was === undefined || ask.replaced
      ? ask
      : {
          scheduled: Math.min(was.scheduled, ask.scheduled),
          latest: Math.max(was.latest, ask.latest),
          priority: Math.min(was.priority, ask.priority) as Queue.Priority,
          replaced: was.replaced,
        };
}

/**
 * Keep the later time a trigger asks of the running message on its row too, at once: should the
 * invocation die, or the run be put back, the row runs again now, and what's due later would be
 * forgotten. A replace's time takes the place of one kept before. The run's end settles the row
 * whole. `ensure` doesn't need it: its receiver, run early, ensures itself again from its mark.
 */
function keepLater(
  sql: SqlStorage,
  type: string,
  key: string,
  ask: QueueRerun,
): void {
  sql.exec(
    "UPDATE actor_queue SET latest = CASE WHEN ?1 AND attempts = 0 THEN ?2 " +
      "ELSE MAX(COALESCE(latest, ?2), ?2) END " +
      "WHERE type = ?3 AND payload = ?4 AND (latest IS NULL OR latest < ?2 OR (?1 AND attempts = 0 AND latest > ?2))",
    ask.replaced ? 1 : 0,
    ask.scheduled,
    type,
    key,
  );
}

/** The queue's next due time, as known, after a row's due time became `scheduled`. */
function noteDue(memory: QueueMemory, scheduled: number): void {
  if (memory.next !== undefined)
    memory.next =
      memory.next === null ? scheduled : Math.min(memory.next, scheduled);
}

// The join of a trigger with a message waiting like it (?1 type, ?2 payload, ?3 messageId,
// ?4 priority, ?5 scheduled, ?6 now, ?7 whether a later time is kept). A row that has failed
// (attempts > 0) keeps every trigger's time as `latest`, so that dropping it runs it once more
// for the triggers it swallowed. Otherwise:
// - earlier than a time still ahead: it's brought forward, and (?7) the time it had is kept. It
//   takes its place in line as a new message would: one waiting for later had no place among those
//   due, and keeping its old one would run it ahead of work queued before it in the same instant;
// - (?7) later than it will run by, and than any later time kept: kept as `latest`;
// - otherwise nothing is written.
const JOIN =
  "INSERT INTO actor_queue (type, payload, messageId, priority, scheduled) VALUES (?1, ?2, ?3, ?4, ?5) " +
  "ON CONFLICT (type, payload) DO UPDATE SET " +
  "priority = MIN(priority, excluded.priority), " +
  "scheduled = CASE WHEN attempts = 0 AND excluded.scheduled < scheduled AND scheduled > ?6 " +
  "THEN excluded.scheduled ELSE scheduled END, " +
  "messageId = CASE WHEN attempts = 0 AND excluded.scheduled < scheduled AND scheduled > ?6 " +
  "THEN excluded.messageId ELSE messageId END, " +
  "latest = CASE " +
  "WHEN attempts > 0 THEN MAX(COALESCE(latest, excluded.scheduled), excluded.scheduled) " +
  "WHEN NOT ?7 THEN latest " +
  "WHEN excluded.scheduled < scheduled AND scheduled > ?6 THEN MAX(COALESCE(latest, scheduled), scheduled) " +
  "WHEN excluded.scheduled > MAX(scheduled, ?6, COALESCE(latest, 0)) THEN excluded.scheduled " +
  "ELSE latest END " +
  "WHERE excluded.priority < priority " +
  "OR (attempts > 0 AND (latest IS NULL OR excluded.scheduled > latest)) " +
  "OR (attempts = 0 AND excluded.scheduled < scheduled AND scheduled > ?6) " +
  "OR (attempts = 0 AND ?7 AND excluded.scheduled > MAX(scheduled, ?6, COALESCE(latest, 0))) " +
  "RETURNING scheduled";

function joinQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
  params: Queue.EnqueueParams,
  keepLatest: boolean,
): void {
  const memory = queueMemory(sql);
  const now = Date.now();
  const scheduled = params.scheduled ?? now;
  const key = JSON.stringify(message);
  if (isRunning(memory, message.type, key)) {
    const ask: QueueRerun = {
      scheduled,
      latest: scheduled,
      priority: params.priority,
      replaced: false,
    };
    askRerun(memory, ask);
    if (keepLatest && scheduled > now) keepLater(sql, message.type, key, ask);
    return;
  }
  const written = sql
    .exec<{ scheduled: number }>(
      JOIN,
      message.type,
      key,
      nextMessageId(memory, now),
      params.priority,
      scheduled,
      now,
      keepLatest ? 1 : 0,
    )
    .toArray()[0];
  if (written !== undefined) noteDue(memory, written.scheduled);
}

/**
 * Queue `message` to run at or after `scheduled` (now when undefined). One like it waiting (its type
 * and payload) is joined: it runs by the earliest time asked, and again by the latest if it ran
 * before it, so every trigger is followed by a run at or after its time; a trigger it covers
 * writes nothing. One like it running runs again after.
 */
function enqueueQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
  params: Queue.EnqueueParams,
): void {
  joinQueueMessage(sql, message, params, true);
}

/**
 * Queue `message` unless one like it waits already, which is brought forward if it was due later
 * and raised if it was less urgent: for an aspect whose own mark says when its work is due, so the
 * message only wakes it. The one waiting keeps its place, where replacing it would send it to the
 * back each time, and a queue that's behind would never reach it. It only moves earlier, and keeps
 * no later time: a receiver whose mark says when it's due, run before then, ensures itself again for
 * that time. One that's running has read what it covers, so it runs again after.
 */
function ensureQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
  params: Queue.EnqueueParams,
): void {
  joinQueueMessage(sql, message, params, false);
}

/**
 * Queue `message` for exactly `scheduled`, in place of one like it waiting (and in a new message's
 * place in line), in the caller's transaction: for an aspect whose mark says when the next is due,
 * where it may be later than the one waiting. One that failed keeps its backoff, and runs once more
 * if it's dropped.
 */
function replaceQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
  params: Queue.EnqueueParams,
): void {
  const memory = queueMemory(sql);
  const now = Date.now();
  const scheduled = params.scheduled ?? now;
  const key = JSON.stringify(message);
  if (isRunning(memory, message.type, key)) {
    const ask: QueueRerun = {
      scheduled,
      latest: scheduled,
      priority: params.priority,
      replaced: true,
    };
    askRerun(memory, ask);
    if (scheduled > now) keepLater(sql, message.type, key, ask);
    return;
  }
  const written = sql
    .exec<{ scheduled: number }>(
      "INSERT INTO actor_queue (type, payload, messageId, priority, scheduled) VALUES (?1, ?2, ?3, ?4, ?5) " +
        "ON CONFLICT (type, payload) DO UPDATE SET " +
        "scheduled = CASE WHEN attempts = 0 THEN excluded.scheduled ELSE scheduled END, " +
        "messageId = CASE WHEN attempts = 0 THEN excluded.messageId ELSE messageId END, " +
        "priority = CASE WHEN attempts = 0 THEN excluded.priority ELSE priority END, " +
        "latest = CASE WHEN attempts = 0 THEN NULL " +
        "ELSE MAX(COALESCE(latest, excluded.scheduled), excluded.scheduled) END " +
        "WHERE attempts > 0 OR scheduled != excluded.scheduled OR priority != excluded.priority " +
        "OR latest IS NOT NULL RETURNING scheduled",
      message.type,
      key,
      nextMessageId(memory, now),
      params.priority,
      scheduled,
    )
    .toArray()[0];
  if (written === undefined) return;
  if (
    memory.next !== undefined &&
    memory.next !== null &&
    written.scheduled > memory.next
  )
    memory.next = undefined; // it may have been the earliest, and is later now
  else noteDue(memory, written.scheduled);
}

/** The first message of `priority` in order: due time, then enqueue order. */
function selectQueueHead(
  sql: SqlStorage,
  priority: number,
): QueueRow | undefined {
  return sql
    .exec<QueueRowRecord>(
      "SELECT " +
        COLUMNS +
        " FROM actor_queue WHERE priority = ? ORDER BY scheduled, messageId LIMIT 1",
      priority,
    )
    .toArray()[0];
}

/** Each lane a message holds (it failed, and waits out its backoff), to when: its hold's end. */
function selectHeldLanes(sql: SqlStorage): Map<string, number> {
  const held = new Map<string, number>();
  for (const r of sql
    .exec<{ lane: string; heldUntil: number }>(
      "SELECT lane, heldUntil FROM actor_queue INDEXED BY actor_queue_held WHERE heldUntil IS NOT NULL",
    )
    .toArray())
    held.set(r.lane, Math.max(held.get(r.lane) ?? 0, r.heldUntil));
  return held;
}

/** At most this many messages of held lanes put back a claim: past it the claim leaves the rest to the next. */
const HELD_SKIP_MAX = 20;

/**
 * When the queue next has something due: the soonest of each priority's first message (one row each);
 * null when it's empty. A message due now in a held lane makes it now: the drain then moves it to its
 * lane's hold's end.
 */
function selectNextQueueDue(sql: SqlStorage): number | null {
  let next: number | null = null;
  for (const priority of PRIORITIES) {
    const head = selectQueueHead(sql, priority);
    if (head !== undefined && (next === null || head.scheduled < next))
      next = head.scheduled;
  }
  return next;
}

/** A claim: the message claimed, if one was due; and when the queue next has something due. */
interface QueueClaim<M extends Queue.Message> {
  readonly claimed: Queue.Claimed<M> | undefined;
  /** `now` when a message was claimed; null when the queue is empty. */
  readonly next: number | null;
}

/**
 * The next message, claimed in memory (nothing written): the first due by `now` in order (priority,
 * then due time, then enqueue order) whose lane, its aspect, has nothing held. Its first message per
 * priority is all a claim reads. A message due in a held lane is moved to the hold's end, so the
 * lane keeps its order and the alarm comes for it then: the only write, and only while a lane is
 * held. When nothing is due, the claim says when something will be, for the alarm.
 */
function claimQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  now: number,
): QueueClaim<M> {
  const memory = queueMemory(sql);
  let next: number | null = null;
  let skipped = 0;
  for (const priority of PRIORITIES) {
    for (;;) {
      const head = selectQueueHead(sql, priority);
      if (head === undefined) break;
      if (head.scheduled > now) {
        if (next === null || head.scheduled < next) next = head.scheduled;
        break;
      }
      memory.held ??= selectHeldLanes(sql);
      const until = memory.held.get(head.lane);
      if (until !== undefined && until > now) {
        if (++skipped > HELD_SKIP_MAX) {
          memory.next = now;
          return { claimed: undefined, next: now };
        }
        sql.exec(
          "UPDATE actor_queue SET scheduled = ? WHERE type = ? AND payload = ?",
          until,
          head.type,
          head.payload,
        );
        continue;
      }
      memory.running = { type: head.type, key: head.payload, rerun: undefined };
      return {
        claimed: {
          type: head.type as M["type"],
          key: head.payload,
          messageId: head.messageId,
          // Written by enqueue from a message of this Domain's union: taken back at its type (a type
          // the running code doesn't know has no policy, and the drain bounds it: queue.ts).
          payload: JSON.parse(head.payload) as M,
          attempts: head.attempts,
          priority: head.priority as Queue.Priority,
          claimedAt: now,
          latest: head.latest,
          heldUntil: head.heldUntil,
        },
        next: now,
      };
    }
  }
  memory.next = next;
  return { claimed: undefined, next };
}

/** What runs the claimed message again: triggers while it ran, and a later time it was asked for. */
function rerunOf(
  memory: QueueMemory,
  claimed: Queue.Claimed<Queue.Message>,
): QueueRerun | undefined {
  const asked = memory.running?.rerun;
  const later =
    claimed.latest !== null && claimed.latest > claimed.claimedAt
      ? claimed.latest
      : null;
  if (later === null || asked?.replaced === true) return asked;
  if (asked === undefined)
    return {
      scheduled: later,
      latest: later,
      priority: claimed.priority,
      replaced: false,
    };
  // Both run: the time asked as it ran, and the later one it kept, whichever comes first.
  return {
    scheduled: Math.min(asked.scheduled, later),
    latest: Math.max(asked.latest, later),
    priority: asked.priority,
    replaced: false,
  };
}

/**
 * Done: the claimed message goes, or, if it was asked for again while it ran or for a later time,
 * waits for that, in a new message's place in line: with its old one, a message that queues itself
 * again would run ahead of all others due at the same time, each time (the clock stands still
 * through a drain that waits on nothing).
 */
function ackQueueMessage(
  sql: SqlStorage,
  claimed: Queue.Claimed<Queue.Message>,
): void {
  const memory = queueMemory(sql);
  const rerun = rerunOf(memory, claimed);
  memory.running = undefined;
  if (claimed.heldUntil !== null) memory.held = undefined;
  if (rerun === undefined) {
    sql.exec(
      "DELETE FROM actor_queue WHERE type = ? AND payload = ?",
      claimed.type,
      claimed.key,
    );
    return;
  }
  sql.exec(
    "UPDATE actor_queue SET messageId = ?, scheduled = ?, latest = ?, priority = ?, attempts = 0, heldUntil = NULL " +
      "WHERE type = ? AND payload = ?",
    nextMessageId(memory, Date.now()),
    rerun.scheduled,
    rerun.latest > rerun.scheduled ? rerun.latest : null,
    rerun.priority,
    claimed.type,
    claimed.key,
  );
  noteDue(memory, rerun.scheduled);
}

/**
 * The claimed message goes back unrun: the drain stopped before it. Nothing written: a later time
 * asked of it meanwhile is on its row already.
 */
function unclaimQueueMessage(sql: SqlStorage): void {
  // A trigger for now, while it was claimed, is covered by its run to come.
  queueMemory(sql).running = undefined;
}

/** How a claimed message is held. */
interface QueueHoldParams {
  /** It and its lane wait until then. */
  readonly until: number;
  /** Its failures, with this one if it's one. */
  readonly attempts: number;
}

/**
 * Hold the claimed message, and its lane, until `until`: its receiver threw, or (a retried alarm)
 * it's about to run and an invocation that dies on it must count, or its type can never fit an
 * invocation's budget. Triggers while it ran are kept as its latest time, for if it's dropped.
 */
function holdQueueMessage(
  sql: SqlStorage,
  claimed: Queue.Claimed<Queue.Message>,
  params: QueueHoldParams,
): void {
  const memory = queueMemory(sql);
  const asked = memory.running?.rerun;
  memory.running = undefined;
  memory.held = undefined;
  sql.exec(
    "UPDATE actor_queue SET heldUntil = ?1, scheduled = MAX(scheduled, ?1), attempts = ?2, " +
      "latest = CASE WHEN ?3 IS NULL THEN latest ELSE MAX(COALESCE(latest, ?3), ?3) END " +
      "WHERE type = ?4 AND payload = ?5",
    params.until,
    params.attempts,
    asked?.latest ?? null,
    claimed.type,
    claimed.key,
  );
  noteDue(memory, params.until);
}

/**
 * Put the claimed message off until `until`, its lane left free: its type is one this code doesn't
 * know, so it waits for code that does (queue.ts, unknown types); or it must not be lost and has
 * failed every attempt, so it's kept and tried again then, its failures so far `attempts`. A hold an
 * attempt marked goes; triggers while it was claimed are kept as its latest time.
 */
function postponeQueueMessage(
  sql: SqlStorage,
  claimed: Queue.Claimed<Queue.Message>,
  until: number,
  attempts: number = claimed.attempts,
): void {
  const memory = queueMemory(sql);
  const asked = memory.running?.rerun;
  memory.running = undefined;
  if (claimed.heldUntil !== null) memory.held = undefined;
  sql.exec(
    "UPDATE actor_queue SET heldUntil = NULL, scheduled = MAX(scheduled, ?1), attempts = ?2, " +
      "latest = CASE WHEN ?3 IS NULL THEN latest ELSE MAX(COALESCE(latest, ?3), ?3) END " +
      "WHERE type = ?4 AND payload = ?5",
    until,
    attempts,
    asked?.latest ?? null,
    claimed.type,
    claimed.key,
  );
  noteDue(memory, until);
}

/**
 * Mark the message about to run as an attempt, holding its lane for `until` should its invocation
 * die: on a retried alarm only, when the last one may have died on it. It stays claimed.
 */
function markQueueAttempt(
  sql: SqlStorage,
  claimed: Queue.Claimed<Queue.Message>,
  params: QueueHoldParams,
): void {
  queueMemory(sql).held = undefined;
  sql.exec(
    "UPDATE actor_queue SET heldUntil = ?, attempts = ? WHERE type = ? AND payload = ?",
    params.until,
    params.attempts,
    claimed.type,
    claimed.key,
  );
}

/**
 * Drop the claimed message at its last attempt. If it was asked for since it first failed, it runs
 * once more for those asks, its attempts started again, at `now` or the latest time asked: the work
 * they asked for is theirs, not the failed one's. Whether it went.
 */
function dropQueueMessage(
  sql: SqlStorage,
  claimed: Queue.Claimed<Queue.Message>,
  now: number,
): boolean {
  const memory = queueMemory(sql);
  const asked = memory.running?.rerun;
  memory.running = undefined;
  memory.held = undefined;
  const again = sql
    .exec<{ scheduled: number }>(
      "UPDATE actor_queue SET messageId = ?5, attempts = 0, heldUntil = NULL, " +
        "scheduled = MAX(?1, COALESCE(latest, ?1), COALESCE(?2, ?1)), latest = NULL " +
        "WHERE type = ?3 AND payload = ?4 AND (latest IS NOT NULL OR ?2 IS NOT NULL) RETURNING scheduled",
      now,
      asked?.latest ?? null,
      claimed.type,
      claimed.key,
      nextMessageId(memory, now),
    )
    .toArray()[0];
  if (again !== undefined) {
    noteDue(memory, again.scheduled);
    return false;
  }
  sql.exec(
    "DELETE FROM actor_queue WHERE type = ? AND payload = ?",
    claimed.type,
    claimed.key,
  );
  return true;
}

/**
 * Whether a message of `type` waits or runs, held or not: for a saga that must not end, and drop it
 * with the object's storage, while another aspect's work it depends on is still being tried.
 */
function selectQueuePending(sql: SqlStorage, type: string): boolean {
  return (
    sql
      .exec<{ one: number }>(
        "SELECT 1 AS one FROM actor_queue WHERE type = ? LIMIT 1",
        type,
      )
      .toArray().length > 0
  );
}

export type {
  QueueRow as Row,
  QueueMemory as Memory,
  QueueClaim as Claim,
  QueueHoldParams as HoldParams,
};
/**
 * Take `message` back, if it waits: what it was for is over. Named by itself, as it was queued. One
 * that's running finishes, and what was asked of it meanwhile goes: its row stays until then, since a
 * trigger after this one is kept on it (should the invocation die first, a later time asked before
 * this runs it once for nothing). The alarm isn't moved: at worst it finds nothing due.
 */
function deleteQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
): void {
  const memory = queueMemory(sql);
  const key = JSON.stringify(message);
  if (isRunning(memory, message.type, key)) {
    if (memory.running !== undefined) memory.running.rerun = undefined;
    return;
  }
  const gone = sql
    .exec<{ heldUntil: number | null }>(
      "DELETE FROM actor_queue WHERE type = ? AND payload = ? RETURNING heldUntil",
      message.type,
      key,
    )
    .toArray()[0];
  // Its lane waited on it: whether anything else holds the lane is read again.
  if (gone !== undefined && gone.heldUntil !== null) memory.held = undefined;
}

export {
  queueMigrations as migrations,
  queueMemory as memory,
  forgetQueueMemory as forget,
  forgetAllQueueMemory as forgetAll,
  enqueueQueueMessage as enqueue,
  ensureQueueMessage as ensure,
  replaceQueueMessage as replace,
  deleteQueueMessage as delete,
  claimQueueMessage as claim,
  ackQueueMessage as ack,
  unclaimQueueMessage as unclaim,
  holdQueueMessage as hold,
  postponeQueueMessage as postpone,
  markQueueAttempt as markAttempt,
  dropQueueMessage as drop,
  selectNextQueueDue as nextDue,
  selectHeldLanes as heldLanes,
  selectQueuePending as pending,
};
