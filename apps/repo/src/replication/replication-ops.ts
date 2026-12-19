// The replication aspect's ops (program event-path.md, piece A): record what a change means to the
// payer's Tenant, and the notifications notify puts for each principal's Inbox (piece D), in the
// change's own transaction, and deliver each destination's stream in order until acked: one
// `replication/deliver` per destination at a time, one subrequest each (repo's `replication`
// claim, through the Tenant or the Inbox port).
//
// A transfer changes the destination: the stream to the old payer ends with `repo/removed`, and a
// new one starts at seq 1 with the repository's facts at the new payer's Tenant, under the new
// generation as its epoch. Inbox streams take the generation as their epoch too, with nothing to
// end: a principal's old stream drains as it is.
//
// Gone or not yet there: 410 means the destination has moved past this stream, and its rows are
// dropped. A plain 404 is retried: objects are constructed explicitly, so a Tenant or Inbox not
// built yet answers 404 as a deleted one does. Only a 404 that lasts GIVE_UP_ATTEMPTS retries
// (about a day at the cap) is taken as gone, loudly, so a deleted account's stream doesn't hold
// the delete saga, or retry, forever.
//
// Interleaving: delivery awaits the destination. Requests may record meanwhile; the cursor only
// moves forward (ackThrough), and a batch that doesn't follow on is answered resendFrom, so
// overlap costs a call and nothing else.
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError, errorText } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as DefaultChecks from "../default-checks/default-checks.ts";
import type * as Events from "../events/events.ts";
import { decisionEntryOf, deliveryOf, onceOf } from "../inbox/inbox-json.ts";
import type * as Stream from "../inbox/stream/stream.ts";
import type * as Notify from "../notify/notify.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Wiki from "../wiki/wiki.ts";
import { parseEvent } from "../tenant/ingest/ingest-ops.ts";
import type * as Ingest from "../tenant/ingest/ingest.ts";
import { isInt, isObject, isStr, isStrs } from "../tenant/tenant-parse.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import * as ReplicationSql from "./replication-sql.ts";
import {
  NONE_ADDED,
  checks,
  created,
  facts,
  review,
  translate,
} from "./replication-translate.ts";
import { destKey, type Delivered, type Dest } from "./replication.ts";

/** What recording needs: the object's SQL, so construction can record before there's a context. */
type Recording = Pick<Repo.Context, "sql">;

/** The first retry waits this long, doubling to RETRY_CAP_MS. */
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 10 * 60_000;

/** A destination still 404 after this many retries (about a day) is taken as gone. */
const GIVE_UP_ATTEMPTS = 160;

/**
 * Whether the repository keeps a stream to its payer's Tenant: every one but a wiki (wiki/wiki.ts),
 * which the Tenant doesn't list, and whose roles are its parent's row's. Its edits reach the
 * Tenant's feed through its parent, when that lands.
 */
const streams = (repo: Repo.Val): boolean => repo.wikiOf === null;

/** Where the repository's stream goes now: its payer's Tenant, at its transfer generation. */
function tenantDest(repo: Repo.Val): Dest {
  return { kind: "tenant", id: repo.tenantId, epoch: repo.generation };
}

/** A principal's Inbox, at the repository's transfer generation. */
function inboxDest(repo: Repo.Val, accountId: number): Dest {
  return { kind: "inbox", id: accountId, epoch: repo.generation };
}

/**
 * Record what `event` means to the payer's Tenant, in the caller's transaction, against `repo` as
 * the change left it. Queues the destination's delivery.
 */
function record(
  context: Recording,
  repo: Repo.Val,
  event: Events.Def,
  now: number,
): void {
  if (!streams(repo)) return;
  const dest = tenantDest(repo);
  if (event.type === "repo.transferred") {
    const before = ReplicationSql.selectPrevious(
      context.sql,
      "tenant",
      dest.epoch,
    );
    if (before !== undefined) {
      const old: Dest = { kind: "tenant", id: before.id, epoch: before.epoch };
      ReplicationSql.append(
        context.sql,
        old,
        {
          type: "repo/removed",
          repoId: repo.repoId,
          why: "repository-transferred",
          cause: AuditSql.currentCause(context.sql),
        },
        now,
      );
      scheduleDelivery(context, destKey(old), now, 0);
    }
    ReplicationSql.append(context.sql, dest, created(repo), now);
    ReplicationSql.append(context.sql, dest, facts(context.sql, repo), now);
    for (const body of checks(context.sql, repo))
      ReplicationSql.append(context.sql, dest, body, now);
    scheduleDelivery(context, destKey(dest), now, 0);
    return;
  }
  const out = translate(context.sql, repo, event);
  if (out.length === 0) return;
  for (const body of out) ReplicationSql.append(context.sql, dest, body, now);
  scheduleDelivery(context, destKey(dest), now, 0);
}

/**
 * A push took back tags that get no event (pushFanout's `quiet`): tell the payer's Tenant, in the
 * caller's transaction, so its feed stops naming what they pointed at.
 */
function recordTagsReplaced(
  context: Recording,
  repo: Repo.Val,
  now: number,
): void {
  if (!streams(repo)) return;
  const dest = tenantDest(repo);
  ReplicationSql.append(
    context.sql,
    dest,
    { type: "repo/tags-replaced", repoId: repo.repoId },
    now,
  );
  scheduleDelivery(context, destKey(dest), now, 0);
}

/**
 * The outbox notify puts on (notify.ts): each `inbox:<accountId>` it names becomes that principal's
 * Inbox stream at the repository's generation, queued like the Tenant's.
 */
function inboxOutbox(
  context: Recording,
  repo: Repo.Val,
  now: number,
): Notify.Outbox {
  return {
    put(dest, item) {
      const accountId = Number(dest.slice("inbox:".length));
      if (!dest.startsWith("inbox:") || !Number.isSafeInteger(accountId))
        throw new Error("notify put to an unknown destination: " + dest);
      // Only an account has an inbox: NOBODY (0) and githost's bots (JOB_ID, MODS_ID) are told nothing.
      if (accountId <= 0) return;
      const to = inboxDest(repo, accountId);
      ReplicationSql.append(context.sql, to, item, now);
      scheduleDelivery(context, destKey(to), now, 0);
    },
  };
}

/** An Inbox stream's row, read back: append wrote it from a Notify.OutboxItem, so it parses. */
function inboxEvent(v: unknown): Stream.Event | null {
  if (!isObject(v) || !isInt(v.seq) || !isInt(v.at)) return null;
  const { seq, at } = v;
  switch (v.type) {
    case "inbox/delivery": {
      if (!isObject(v.delivery)) return null;
      const delivery = deliveryOf(v.delivery);
      if (typeof delivery === "string") return null;
      return { seq, at, type: "inbox/delivery", delivery };
    }
    case "inbox/watch-put": {
      const w = v.watch;
      if (
        !isObject(w) ||
        !isInt(w.repoId) ||
        !isStr(w.watchId) ||
        (w.ref !== null && !isStr(w.ref)) ||
        !isStrs(w.paths)
      )
        return null;
      const once = onceOf(w.once);
      return {
        seq,
        at,
        type: "inbox/watch-put",
        watch: {
          repoId: w.repoId,
          watchId: w.watchId,
          ref: w.ref,
          paths: w.paths,
          ...(once === undefined ? {} : { once }),
        },
      };
    }
    case "inbox/watch-delete": {
      const w = v.watch;
      if (!isObject(w) || !isInt(w.repoId) || !isStr(w.watchId)) return null;
      return {
        seq,
        at,
        type: "inbox/watch-delete",
        watch: { repoId: w.repoId, watchId: w.watchId },
      };
    }
    case "inbox/subscription-put":
    case "inbox/subscription-delete":
      return isInt(v.repoId) && isInt(v.since)
        ? { seq, at, type: v.type, repoId: v.repoId, since: v.since }
        : null;
    case "inbox/decision": {
      const decision = decisionEntryOf(v.decision);
      if (typeof decision === "string") return null;
      return { seq, at, type: "inbox/decision", decision };
    }
    default:
      return null;
  }
}

/** Send what `cursor` hasn't acked to its destination: undefined when nothing is pending. */
async function send(
  context: Repo.Context,
  cursor: ReplicationSql.CursorRow,
): Promise<Ingest.DeliverAnswer | undefined> {
  const { sql } = context;
  const stream = {
    kind: "repo",
    id: context.entity.repoId,
    epoch: cursor.epoch,
  } as const;
  if (cursor.kind === "tenant") {
    const events = ReplicationSql.selectPending(
      sql,
      cursor.dest,
      cursor.acked,
      parseEvent,
    );
    if (events.length === 0) return undefined;
    return context.ports.tenant.deliver(cursor.id, { stream, events });
  }
  const events = ReplicationSql.selectPending(
    sql,
    cursor.dest,
    cursor.acked,
    inboxEvent,
  );
  if (events.length === 0) return undefined;
  return context.ports.inbox.deliver(cursor.id, { stream, events });
}

/**
 * One delivery of what `dest` hasn't acked, up to MAX_DELIVER_EVENTS. `attempt` counts the
 * failures before it, which decides when a lasting 404 is taken as gone.
 */
async function deliver(
  context: Repo.Context,
  dest: string,
  attempt = 0,
): Promise<Delivered> {
  const { sql } = context;
  const cursor = ReplicationSql.selectCursor(sql, dest);
  if (cursor === undefined || cursor.acked >= cursor.lastSeq) return "done";
  let answer: Ingest.DeliverAnswer | undefined;
  try {
    answer = await send(context, cursor);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 0;
    if (status === 410 || (status === 404 && attempt >= GIVE_UP_ATTEMPTS)) {
      console.error(
        "replication: " +
          dest +
          " is gone (" +
          String(status) +
          (status === 404 ? ", after " + String(attempt) + " retries" : "") +
          "): its " +
          String(cursor.lastSeq - cursor.acked) +
          " unacked events are dropped",
      );
      ReplicationSql.dropDest(sql, dest);
      return "done";
    }
    if (status === 404)
      console.warn("replication: " + dest + " isn't there yet: retried");
    else
      console.error(
        "replication: delivery to " + dest + " failed: " + errorText(error),
      );
    return "failed";
  }
  if (answer === undefined) return "done";
  if ("resendFrom" in answer) {
    const now = ReplicationSql.selectCursor(sql, dest);
    if (now === undefined) return "done";
    if (answer.resendFrom - 1 > now.acked) {
      // The destination holds more than this cursor knew: catch up to it.
      ReplicationSql.ackThrough(sql, dest, answer.resendFrom - 1);
      return "more";
    }
    const oldest = ReplicationSql.selectOldest(sql, dest);
    if (oldest === undefined || answer.resendFrom < oldest) {
      console.error(
        "replication: " +
          dest +
          " asks to resend from " +
          String(answer.resendFrom) +
          ", which this repository no longer holds",
      );
      return "failed";
    }
    return "more";
  }
  if (answer.refused.length > 0)
    console.error("replication: " + dest + " refused", answer.refused);
  const acked = ReplicationSql.ackThrough(sql, dest, answer.acked);
  const after = ReplicationSql.selectCursor(sql, dest);
  return after !== undefined && acked < after.lastSeq ? "more" : "done";
}

/**
 * Record the repository's facts for the payer's Tenant, in the caller's transaction, with no event:
 * the ref-write door's (RefsOps.apply), so every writer's moved refs reach the row (its last push,
 * refs and pushed order), the merge queue's own branches too. Nothing before the repository's row.
 */
function recordFacts(context: Recording, now: number): void {
  const repo = RepoSql.select(context.sql);
  if (repo === undefined || !streams(repo)) return;
  const dest = tenantDest(repo);
  ReplicationSql.append(context.sql, dest, facts(context.sql, repo), now);
  scheduleDelivery(context, destKey(dest), now, 0);
}

/** Whether the default branch passes changed (DefaultChecksOps), in the caller's transaction, with no event. */
function recordChecks(
  context: Recording,
  value: DefaultChecks.Val,
  now: number,
): void {
  const repo = RepoSql.select(context.sql);
  if (repo === undefined || !streams(repo)) return;
  const dest = tenantDest(repo);
  ReplicationSql.append(
    context.sql,
    dest,
    { type: "repo/checks", repoId: repo.repoId, checks: value },
    now,
  );
  scheduleDelivery(context, destKey(dest), now, 0);
}

/**
 * The agent that made this repository and its chain, sent right behind its `repo/created` in the transaction that
 * constructs it: the Tenant makes the maker admin as it lists it, when it's an agent of the owner's
 * (its chain reaches it through the maker, not by a role of its own). Apart from the event, whose
 * payload the repository's readers see.
 */
function recordMakers(
  context: Recording,
  repo: Repo.Val,
  makers: readonly number[],
  now: number,
): void {
  if (makers.length === 0 || !streams(repo)) return;
  const dest = tenantDest(repo);
  ReplicationSql.append(
    context.sql,
    dest,
    {
      type: "repo/made",
      repoId: repo.repoId,
      makers,
      cause: AuditSql.currentCause(context.sql),
    },
    now,
  );
  scheduleDelivery(context, destKey(dest), now, 0);
}

/**
 * Pull `number`'s entry as it stands, sent outside an event: a merge queue step changes where it
 * stands without one. One entry, bounded like any event's.
 */
function recordReview(context: Recording, number: number, now: number): void {
  const repo = RepoSql.select(context.sql);
  if (repo === undefined || !streams(repo)) return;
  const dest = tenantDest(repo);
  ReplicationSql.append(
    context.sql,
    dest,
    review(context.sql, repo.repoId, number, NONE_ADDED),
    now,
  );
  scheduleDelivery(context, destKey(dest), now, 0);
}

/**
 * Pages of the repository's wiki as its wiki handed them over (program#442): each as it stands, or
 * gone, after whatever the repository recorded before. At most Wiki.MAX_SHARED a call.
 */
function recordWikiPages(
  context: Recording,
  pages: readonly Wiki.SharedPage[],
  now: number,
): void {
  const repo = RepoSql.select(context.sql);
  if (repo === undefined || !streams(repo) || pages.length === 0) return;
  const dest = tenantDest(repo);
  const { repoId } = repo;
  for (const { path, page } of pages)
    ReplicationSql.append(
      context.sql,
      dest,
      page === null
        ? { type: "wiki/page-removed", repoId, path }
        : { type: "wiki/page", repoId, path, ...page },
      now,
    );
  scheduleDelivery(context, destKey(dest), now, 0);
}

/**
 * Queue `dest`'s delivery for `dueAt`, unless one is queued already for no later. The cursor's
 * due_at is the mark: the receiver clears it first, so at most one is queued per destination.
 */
function scheduleDelivery(
  context: Recording,
  dest: string,
  dueAt: number,
  attempt: number,
): void {
  const cursor = ReplicationSql.selectCursor(context.sql, dest);
  if (cursor === undefined) return;
  if (cursor.dueAt !== null && cursor.dueAt <= dueAt) return;
  ReplicationSql.setDue(context.sql, dest, dueAt);
  QueueSql.enqueue(
    context.sql,
    { type: "replication/deliver", dest, attempt },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: dueAt },
  );
}

/** The queued delivery: clear the mark, deliver, and queue the next if anything is left. */
async function deliverQueued(
  context: Repo.Context,
  dest: string,
  attempt: number,
): Promise<void> {
  ReplicationSql.setDue(context.sql, dest, null);
  const result = await deliver(context, dest, attempt);
  const now = Date.now();
  if (result === "more") scheduleDelivery(context, dest, now, 0);
  if (result === "failed")
    scheduleDelivery(
      context,
      dest,
      now + Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS),
      attempt + 1,
    );
}

/** Whether every destination has acked all it was sent: what the delete saga waits for. */
function drained(context: Repo.Context): boolean {
  return ReplicationSql.drained(context.sql);
}

export type { Recording };
export {
  deliver,
  deliverQueued,
  drained,
  inboxDest,
  inboxOutbox,
  record,
  recordChecks,
  recordFacts,
  recordMakers,
  recordReview,
  recordTagsReplaced,
  recordWikiPages,
  scheduleDelivery,
  tenantDest,
};
