// The stream aspect's ops: `POST /replication/deliver`, a Repo's notifications for this principal
// (and the decisions its record asks of them, applied by version) in seq order (program notebooks/notify-at-ingest.md). One transaction applies the batch: each
// delivery goes through the threads aspect's own deliver, which also ignores an event it has
// seen, so a resend is harmless twice over.
import { HttpError } from "@githost/lib/http-error";
import { isInt, isObject, isStr, isStrs } from "../../tenant/tenant-parse.ts";
import type * as Ctx from "../inbox-context.ts";
import * as DecisionsSql from "../decisions/decisions-sql.ts";
import { decisionEntryOf, deliveryOf, onceOf } from "../inbox-json.ts";
import type * as Inbox from "../inbox.ts";
import * as ThreadsOps from "../threads/threads-ops.ts";
import * as SubscriptionsSql from "../subscriptions/subscriptions-sql.ts";
import * as WatchesSql from "../watches/watches-sql.ts";
import * as Stream from "./stream.ts";
import * as StreamSql from "./stream-sql.ts";

/** What one event does, as parsed: null when it reads as none of them (refused, not applied). */
type Applied =
  | { readonly kind: "delivery"; readonly delivery: Inbox.Delivery }
  | { readonly kind: "watch-put"; readonly watch: Inbox.WatchCopy }
  | { readonly kind: "watch-delete"; readonly watch: Inbox.WatchCopyRef }
  | {
      readonly kind: "subscription-put";
      readonly subscription: Inbox.RepoSubscription;
    }
  | {
      readonly kind: "subscription-delete";
      readonly subscription: Inbox.RepoSubscription;
    }
  | { readonly kind: "decision"; readonly decision: Inbox.DecisionEntry };

/** A batch as parsed: each event's effect, or null when it isn't one (refused, not applied). */
interface ParsedEvent {
  readonly seq: number;
  readonly applied: Applied | null;
}

interface ParsedBatch {
  readonly stream: Stream.Ref;
  readonly events: readonly ParsedEvent[];
}

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

function streamOf(v: unknown): Stream.Ref {
  if (
    isObject(v) &&
    v.kind === "repo" &&
    isInt(v.id) &&
    v.id > 0 &&
    (v.epoch === undefined || (isInt(v.epoch) && v.epoch >= 0))
  )
    return { kind: "repo", id: v.id, epoch: v.epoch ?? 0 };
  return contract("stream must be {kind: 'repo', id, epoch?}");
}

/** A watch's id as the Repo names it (watches.ts WATCH_ID): a bad sender can't write odd keys. */
const WATCH_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const isWatchId = (v: unknown): v is string => isStr(v) && WATCH_ID.test(v);

/** The most globs a watch's copy carries (the Repo's cap is 10; this is the contract's). */
const MAX_WATCH_PATHS = 20;

/** A watch's copy, named by the stream's repository; null when it doesn't read as one. */
function watchCopyOf(v: unknown, repoId: number): Inbox.WatchCopy | null {
  if (!isObject(v) || v.repoId !== repoId || !isWatchId(v.watchId)) return null;
  if (v.ref !== null && !isStr(v.ref)) return null;
  if (!isStrs(v.paths) || v.paths.length > MAX_WATCH_PATHS) return null;
  const once = onceOf(v.once);
  if (v.once !== undefined && once === undefined) return null;
  return {
    repoId,
    watchId: v.watchId,
    ref: v.ref,
    paths: v.paths,
    ...(once === undefined ? {} : { once }),
  };
}

function appliedOf(
  e: Readonly<Record<string, unknown>>,
  repoId: number,
): Applied | null {
  switch (e.type) {
    case "inbox/delivery": {
      if (!isObject(e.delivery)) return null;
      const d = deliveryOf(e.delivery);
      return typeof d === "string" ? null : { kind: "delivery", delivery: d };
    }
    case "inbox/watch-put": {
      const watch = watchCopyOf(e.watch, repoId);
      return watch === null ? null : { kind: "watch-put", watch };
    }
    case "inbox/watch-delete": {
      const w = e.watch;
      return isObject(w) && w.repoId === repoId && isWatchId(w.watchId)
        ? { kind: "watch-delete", watch: { repoId, watchId: w.watchId } }
        : null;
    }
    case "inbox/subscription-put":
      return e.repoId === repoId && isInt(e.since)
        ? { kind: "subscription-put", subscription: { repoId, at: e.since } }
        : null;
    case "inbox/subscription-delete":
      return e.repoId === repoId && isInt(e.since)
        ? {
            kind: "subscription-delete",
            subscription: { repoId, at: e.since },
          }
        : null;
    case "inbox/decision": {
      const decision = decisionEntryOf(e.decision);
      return typeof decision === "string"
        ? null
        : { kind: "decision", decision };
    }
    default:
      return null;
  }
}

function eventOf(e: unknown, repoId: number): ParsedEvent {
  if (!isObject(e) || !isInt(e.seq) || e.seq < 1)
    return contract("Every event needs a seq of at least 1");
  return { seq: e.seq, applied: appliedOf(e, repoId) };
}

function parseBatch(body: unknown): ParsedBatch {
  if (!isObject(body)) return contract("Body is not an object");
  const stream = streamOf(body.stream);
  if (!Array.isArray(body.events)) return contract("events must be a list");
  if (body.events.length > Stream.MAX_EVENTS)
    throw new HttpError({
      status: 413,
      type: "too-many-events",
      message: "At most " + String(Stream.MAX_EVENTS) + " events a batch",
    });
  const events = body.events.map((e: unknown) => eventOf(e, stream.id));
  // Increasing, with gaps: the Repo numbers its items by its log (replication-ops.ts SLOTS).
  for (let i = 1; i < events.length; i++)
    if ((events[i]?.seq ?? 0) <= (events[i - 1]?.seq ?? 0))
      contract("Events must be in increasing seq order");
  return { stream, events };
}

/** One event's effect, in the batch's transaction. */
function apply(context: Ctx.Context, applied: Applied, now: number): void {
  switch (applied.kind) {
    case "delivery":
      ThreadsOps.deliverIn(context, applied.delivery, now);
      return;
    case "watch-put":
      WatchesSql.put(context.sql, applied.watch, now);
      return;
    case "watch-delete":
      WatchesSql.delete(context.sql, applied.watch);
      return;
    case "subscription-put":
      SubscriptionsSql.put(context.sql, applied.subscription);
      return;
    case "subscription-delete":
      SubscriptionsSql.delete(context.sql, applied.subscription);
      return;
    case "decision":
      DecisionsSql.feed(context.sql, [applied.decision], now);
      return;
  }
}

/** The batch's deliveries not acked yet: what a retired agent's Inbox passes on before it acks them. */
function unacked(
  context: Ctx.Context,
  batch: ParsedBatch,
): readonly Inbox.Delivery[] {
  const at = StreamSql.place(context.sql, batch.stream);
  const acked =
    at === undefined || batch.stream.epoch > at.epoch ? 0 : at.acked;
  if (at !== undefined && batch.stream.epoch < at.epoch) return [];
  return batch.events.flatMap((e) =>
    e.seq > acked && e.applied?.kind === "delivery" ? [e.applied.delivery] : [],
  );
}

/**
 * `POST /replication/deliver`: apply the batch in one transaction. Events at or before the last
 * ack are acked again. Seqs increase with gaps (the Repo numbers its items by its log), and the Repo
 * keeps what isn't acked and sends it in order, so a gap is never a loss. An event that reads as
 * none of a delivery, a watch's put or delete, or a decision is refused and acked past, as the
 * Tenant does. A newer epoch starts over; an older one is 410 `stream-superseded`.
 */
function deliver(context: Ctx.Context, batch: ParsedBatch): Stream.Answer {
  const now = context.ports.now();
  return context.storage.transactionSync((): Stream.Answer => {
    const at = StreamSql.place(context.sql, batch.stream);
    if (at !== undefined && batch.stream.epoch < at.epoch)
      throw new HttpError({
        status: 410,
        type: "stream-superseded",
        message:
          "This repository's stream is at epoch " +
          String(at.epoch) +
          "; epoch " +
          String(batch.stream.epoch) +
          " is superseded",
      });
    const acked =
      at === undefined || batch.stream.epoch > at.epoch ? 0 : at.acked;
    const first = batch.events[0];
    if (first === undefined) return { acked, refused: [] };
    const refused: number[] = [];
    let last = acked;
    for (const { seq, applied } of batch.events) {
      if (seq <= acked) continue;
      if (applied === null) {
        console.error(
          "inbox: refused repo " +
            String(batch.stream.id) +
            "." +
            String(batch.stream.epoch) +
            " seq " +
            String(seq),
        );
        refused.push(seq);
      } else apply(context, applied, now);
      last = seq;
    }
    if (last > acked) StreamSql.setAckedSeq(context.sql, batch.stream, last);
    return { acked: last, refused };
  });
}

export { deliver, parseBatch as parse, unacked };
