// The replication aspect's ops (program event-path.md, piece A): record what a change means to the
// payer's Tenant, in the change's own transaction, and deliver it in order until acked: one
// `replication/deliver` per destination, one subrequest each (TenantClient.deliver, repo's
// `replication` claim, through the Tenant port).
//
// A transfer changes the destination: the stream to the old payer ends with `repo/removed`, and a
// new one starts at seq 1 with the repository's facts at the new payer's Tenant, under the new
// generation as its epoch. A destination that answers 404 or 410 is gone: its rows are dropped.
//
// Interleaving: delivery awaits the Tenant. Requests may record meanwhile; the cursor only moves
// forward (ackThrough), and the Tenant answers a batch that doesn't follow on with resendFrom, so
// overlap costs a call and nothing else.
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Events from "../events/events.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as ReplicationSql from "./replication-sql.ts";
import { created, translate } from "./replication-translate.ts";
import { destKey, type Delivered, type Dest } from "./replication.ts";

/** What recording needs: the object's SQL, so construction can record before there's a context. */
type Recording = Pick<Repo.Context, "sql">;

/** The first retry waits this long, doubling to RETRY_CAP_MS. */
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 10 * 60_000;

/** Where the repository's stream goes now: its payer's Tenant, at its transfer generation. */
function tenantDest(repo: Repo.Val): Dest {
  return { kind: "tenant", id: repo.tenantId, epoch: repo.generation };
}

/**
 * Record what `event` means downstream, in the caller's transaction (after the change it reports,
 * so the repository's row is as the change left it). Queues each touched destination's delivery.
 */
function record(context: Recording, event: Events.Def, now: number): void {
  const repo = RepoSql.select(context.sql);
  if (repo === undefined) return;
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
        { type: "repo/removed", repoId: repo.repoId },
        now,
      );
      scheduleDelivery(context, destKey(old), now, 0);
    }
    ReplicationSql.append(context.sql, dest, created(repo), now);
    scheduleDelivery(context, destKey(dest), now, 0);
    return;
  }
  const out = translate(context.sql, repo, event);
  if (out.length === 0) return;
  for (const body of out) ReplicationSql.append(context.sql, dest, body, now);
  scheduleDelivery(context, destKey(dest), now, 0);
}

/** One delivery of what `dest` hasn't acked, up to MAX_DELIVER_EVENTS. */
async function deliver(
  context: Repo.Context,
  dest: string,
): Promise<Delivered> {
  const { sql } = context;
  const cursor = ReplicationSql.selectCursor(sql, dest);
  if (cursor === undefined || cursor.acked >= cursor.lastSeq) return "done";
  const events = ReplicationSql.selectPending(sql, dest, cursor.acked);
  if (events.length === 0) return "done";
  let answer: Awaited<ReturnType<Repo.Ports["tenant"]["deliver"]>>;
  try {
    answer = await context.ports.tenant.deliver(cursor.id, {
      stream: { kind: "repo", id: context.entity.repoId, epoch: cursor.epoch },
      events,
    });
  } catch (error) {
    if (
      error instanceof HttpError &&
      (error.status === 404 || error.status === 410)
    ) {
      console.warn(
        "replication: " +
          dest +
          " is gone (" +
          String(error.status) +
          "): dropped",
      );
      ReplicationSql.dropDest(sql, dest);
      return "done";
    }
    console.error("replication: delivery to " + dest + " failed", error);
    return "failed";
  }
  if ("resendFrom" in answer) {
    const now = ReplicationSql.selectCursor(sql, dest);
    if (now === undefined) return "done";
    if (answer.resendFrom - 1 > now.acked) {
      // The Tenant holds more than this cursor knew: catch up to it.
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
  const result = await deliver(context, dest);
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
  record,
  scheduleDelivery,
  tenantDest,
};
