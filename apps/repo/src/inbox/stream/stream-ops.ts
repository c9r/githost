// The stream aspect's ops: `POST /replication/deliver`, a Repo's notifications for this principal
// (and the decisions its record asks of them, applied by version) in seq order (program notebooks/notify-at-ingest.md). One transaction applies the batch: each
// delivery goes through the threads aspect's own deliver, which also ignores an event it has
// seen, so a resend is harmless twice over.
import { HttpError } from "@githost/lib/http-error";
import { isInt, isObject, isStr } from "../../tenant/tenant-parse.ts";
import type * as Ctx from "../inbox-context.ts";
import * as DecisionsSql from "../decisions/decisions-sql.ts";
import { decisionEntryOf, deliveryOf } from "../inbox-json.ts";
import type * as Inbox from "../inbox.ts";
import * as ThreadsOps from "../threads/threads-ops.ts";
import * as Stream from "./stream.ts";
import * as StreamSql from "./stream-sql.ts";

/** What an event applies: a delivery, a decision, or null when it's neither (refused, not applied). */
type Applied =
  | { readonly kind: "delivery"; readonly delivery: Inbox.Delivery }
  | { readonly kind: "decision"; readonly decision: Inbox.DecisionEntry }
  | null;

/** A batch as parsed: each event at its seq. */
interface ParsedEvent {
  readonly seq: number;
  readonly applied: Applied;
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

function eventOf(e: unknown): ParsedEvent {
  if (!isObject(e) || !isInt(e.seq) || e.seq < 1)
    return contract("Every event needs a seq of at least 1");
  if (e.type === "inbox/decision") {
    const decision = decisionEntryOf(e.decision);
    return {
      seq: e.seq,
      applied:
        typeof decision === "string" ? null : { kind: "decision", decision },
    };
  }
  if (!isStr(e.type) || e.type !== "inbox/delivery" || !isObject(e.delivery))
    return { seq: e.seq, applied: null };
  const d = deliveryOf(e.delivery);
  return {
    seq: e.seq,
    applied: typeof d === "string" ? null : { kind: "delivery", delivery: d },
  };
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
  const events = body.events.map(eventOf);
  for (let i = 1; i < events.length; i++)
    if (events[i]?.seq !== (events[i - 1]?.seq ?? 0) + 1)
      contract("Events must be in seq order and contiguous");
  return { stream, events };
}

/**
 * `POST /replication/deliver`: apply the batch in one transaction. Events at or before the last
 * ack are acked again; a batch that starts past the next seq is answered `resendFrom`, and nothing
 * is applied. An event that isn't a delivery is refused and acked past, as the Tenant does. A newer
 * epoch starts over at seq 1; an older one is 410 `stream-superseded`.
 */
function deliver(context: Ctx.Context, body: unknown): Stream.Answer {
  const batch = parseBatch(body);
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
    if (first.seq > acked + 1) return { resendFrom: acked + 1 };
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
      } else if (applied.kind === "delivery")
        ThreadsOps.deliverIn(context, applied.delivery, now);
      else DecisionsSql.feed(context.sql, [applied.decision], now);
      last = seq;
    }
    if (last > acked) StreamSql.setAckedSeq(context.sql, batch.stream, last);
    return { acked: last, refused };
  });
}

export { deliver };
