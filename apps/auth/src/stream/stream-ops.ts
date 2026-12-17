// The stream aspect's ops: record an account fact on the Account stream, and deliver what the home
// Tenant hasn't acked, in order (repo's ingest, POST /replication/deliver, one subrequest).
//
// A fact is recorded in the same synchronous stretch as the row change it reports, so the two
// commit together. Delivery comes after, and may fail; what isn't acked stays, and the stream's one
// queued delivery (stream-actor.ts) carries on until it is.
//
// Interleaving: delivery awaits the Tenant. Another request may record meanwhile, or deliver the
// same events; the cursor only moves forward (ackThrough), and the Tenant answers a batch that
// doesn't follow on with where to resend from, so overlap costs a call and nothing else.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import { signService } from "../sign.ts";
import type * as Stream from "./stream.ts";
import * as StreamSql from "./stream-sql.ts";

/** The first retry waits this long, doubling to RETRY_CAP_MS. */
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 10 * 60_000;

/** The account's home Tenant: its owner's for an agent, its own for a person or an organization. */
function homeOf(entity: Account.Val): number {
  return entity.ownerId ?? entity.accountId;
}

/** Record `fact` on the stream: its seq. Call it in the stretch that writes the change it reports. */
function record(
  context: Account.Context,
  fact: Stream.Fact,
  now: number,
): number {
  return StreamSql.appendEvent(context.sql, fact, now);
}

/** One delivery of what's unacked, up to MAX_DELIVER events. */
async function deliver(
  context: Account.Context,
  rid: string,
): Promise<Stream.Delivered> {
  const { sql, entity, env } = context;
  const before = StreamSql.selectCursor(sql);
  if (before.acked >= before.lastSeq) return "done";
  const events = StreamSql.selectPending(sql, before.acked);
  let answer: TenantClient.Ingest.DeliverAnswer;
  try {
    const token = await signService({
      keys: env.SERVICE_KEYS,
      purpose: "replication",
      aud: ["repo"],
      acting: { for: entity.accountId },
      rid,
    });
    answer = await TenantClient.deliver(
      { TenantDomain: env.TenantDomain, token },
      { tenantId: homeOf(entity) },
      { stream: { kind: "account", id: entity.accountId }, events },
    );
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500)
      console.error("stream: delivery failed", error);
    else console.error("stream: delivery refused", error.status, error.type);
    return "failed";
  }
  if ("resendFrom" in answer) {
    const oldest = StreamSql.selectOldestSeq(sql);
    if (answer.resendFrom - 1 > StreamSql.selectCursor(sql).acked) {
      // The Tenant holds more than this cursor knew: catch up to it.
      StreamSql.ackThrough(sql, answer.resendFrom - 1);
    } else if (oldest === undefined || answer.resendFrom < oldest) {
      console.error(
        "stream: the Tenant asks to resend from " +
          answer.resendFrom +
          ", which this account no longer holds",
      );
      return "failed";
    }
    return "more";
  }
  if (answer.refused.length > 0)
    console.error("stream: the Tenant refused events", answer.refused);
  const acked = StreamSql.ackThrough(sql, answer.acked);
  return acked < StreamSql.selectCursor(sql).lastSeq ? "more" : "done";
}

/**
 * Queue the stream's delivery for `dueAt`, unless one is queued already for no later. The cursor's
 * dueAt is the mark: the receiver clears it first, so at most one delivery is queued at a time.
 */
function scheduleDelivery(
  context: Account.Context,
  dueAt: number,
  attempt: number,
): void {
  const { sql } = context;
  const { dueAt: queued } = StreamSql.selectCursor(sql);
  if (queued !== null && queued <= dueAt) return;
  StreamSql.setDue(sql, dueAt);
  QueueSql.enqueue(
    sql,
    { type: "stream/deliver", attempt },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: dueAt },
  );
}

/** Queue a delivery when anything recorded is still unacked; nothing when all of it was delivered. */
function schedulePending(context: Account.Context, now: number): void {
  const { acked, lastSeq } = StreamSql.selectCursor(context.sql);
  if (acked < lastSeq) scheduleDelivery(context, now, 0);
}

/** When the next try after `attempt` failed tries is due. */
function retryAt(now: number, attempt: number): number {
  return now + Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS);
}

/**
 * Deliver now, on the request's own call: what a change that must be in force when it answers
 * (an agent's grant) uses. Whatever it leaves is queued. Answers how it went.
 */
async function deliverNow(
  context: Account.Context,
  rid: string,
): Promise<Stream.Delivered> {
  const result = await deliver(context, rid);
  const now = Date.now();
  if (result === "more") scheduleDelivery(context, now, 0);
  if (result === "failed") scheduleDelivery(context, retryAt(now, 0), 1);
  return result;
}

/** The queued delivery: clear the mark, deliver, and queue the next if anything is left. */
async function deliverQueued(
  context: Account.Context,
  attempt: number,
): Promise<void> {
  StreamSql.setDue(context.sql, null);
  const result = await deliver(context, crypto.randomUUID());
  const now = Date.now();
  if (result === "more") scheduleDelivery(context, now, 0);
  if (result === "failed")
    scheduleDelivery(context, retryAt(now, attempt), attempt + 1);
}

export {
  deliver,
  deliverNow,
  deliverQueued,
  homeOf,
  record,
  scheduleDelivery,
  schedulePending,
};
