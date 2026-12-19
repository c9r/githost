// What an agent hadn't heard when it was retired, handed to whoever stands in for it, so nobody's
// answer or message is lost with it. A slot says what's unheard itself: what differs between what
// the agent last saw and what is now. Each turn hands on one page, oldest first, and then reads it
// here, so the next finds only what's left and there's no cursor to keep.
//
// A line goes as the deliveries it was made of, each change at its own version, and settles at the
// heir by the heir's own role. A message goes by itself, by the way one to a retired agent does: its
// sender may message the heir, or it stays. What stays behind: what only concerned the agent
// (inbox-addressed.ts), what it had muted, and what its heir did themselves.
import type * as Queue from "@githost/lib/queue";
import { PRIORITY_BACKGROUND } from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { parseText, reachOf, repoRefOf, stored } from "../inbox-json.ts";
import { actorOf, isIdList, isReason, subjectOf } from "../inbox-json.ts";
import type * as Ctx from "../inbox-context.ts";
import { addressed } from "../inbox-addressed.ts";
import type * as Inbox from "../inbox.ts";
import * as MutesSql from "../mutes/mutes-sql.ts";
import * as SlotsOps from "../slots/slots-ops.ts";
import * as SlotsSql from "../slots/slots-sql.ts";
import * as Stream from "../stream/stream.ts";
import * as ThreadsOps from "../threads/threads-ops.ts";
import * as HeirOps from "./heir-ops.ts";

/** Subjects one turn reads at most. */
const HANDOFF_PAGE = 20;
const RETRY_MS = 5_000;
const RETRY_CAP_MS = 300_000;

interface HandoffMessage {
  readonly type: "heir/handoff";
  /** Turns in a row that failed, for the backoff. */
  readonly failed: number;
}

const handoffPolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  why:
    "Whoever wrote to the agent believes it was heard, and nothing else would ever pass it on. Queued " +
    "because it's a page at a time. A failed call is tried again with a backoff, and never thrown; the " +
    "heir ignores what it already has.",
  // Who stands in, who sent a message, and the heir's Inbox.
  cost: 3,
};

/** Hand on what's unheard, soon. Call inside the transaction that retires the agent. */
function arm(context: Ctx.Context, failed = 0): void {
  QueueSql.enqueue(
    context.sql,
    { type: "heir/handoff", failed },
    {
      priority: PRIORITY_BACKGROUND,
      scheduled:
        context.ports.now() +
        (failed === 0
          ? 0
          : Math.min(RETRY_MS * 2 ** (failed - 1), RETRY_CAP_MS)),
    },
  );
}

const idsOf = (v: unknown): readonly number[] | undefined =>
  isIdList(v) ? v : undefined;

/** The deliveries a slot's unheard changes make: one for each reason and version among them. */
function deliveriesOf(
  context: Ctx.Context,
  row: SlotsSql.UnheardRow,
  heirId: number,
  t: number,
): readonly Inbox.Delivery[] {
  const { accountId } = context.entity;
  const subject = subjectOf(parseText(row.subject));
  const by = stored(row.by, idsOf) ?? [];
  if (
    subject === undefined ||
    // The heir's own doing, all of it: they know.
    (by.length > 0 && by.every((id) => id === heirId)) ||
    MutesSql.isMuted(context.sql, row.key, row.repoId, t)
  )
    return [];
  const actor = stored(row.actor, actorOf) ?? null;
  const seen = SlotsSql.heldOf(row.seen);
  const now = SlotsSql.heldOf(row.now);
  const parts = new Map<
    string,
    {
      readonly reason: Inbox.Reason;
      readonly v: number;
      readonly now: Record<string, string>;
      readonly was: Record<string, string>;
    }
  >();
  for (const k of SlotsOps.differing(seen, now)) {
    const held = now[k];
    if (held === undefined) continue;
    const [value, v, reason] = held;
    if (!isReason(reason) || !addressed(reason)) continue;
    const id = String(v) + "|" + reason;
    const part = parts.get(id) ?? { reason, v, now: {}, was: {} };
    part.now[k] = value;
    part.was[k] = seen[k]?.[0] ?? "";
    parts.set(id, part);
  }
  return [...parts].map(([id, part]) => ({
    event: "handoff:" + String(accountId) + "|" + row.key + "|" + id,
    repo: stored(row.repo, repoRefOf) ?? null,
    subject,
    reason: part.reason,
    involved: null,
    // The heir was the last of several: the line doesn't say it was their own.
    actor: actor?.accountId === heirId ? null : actor,
    retiredMentionId: row.retiredMentionId ?? accountId,
    watch: null,
    state: { v: part.v, now: part.now, was: part.was },
    look: false,
    admin: false,
    reach: reachOf(row.reach) ?? null,
    // Arriving now: a reader asking only what's new since its last look still finds it.
    at: t,
  }));
}

/** A message, sent on as its sender's, under the id it has. Nothing when its sender is gone. */
async function passMessage(
  context: Ctx.Context,
  d: Inbox.Delivery,
  heirId: number,
): Promise<void> {
  const text = d.state?.now.message;
  const id = d.subject.id;
  if (d.actor === null || text === undefined || id === undefined) return;
  const sender = await context.ports.heir.sender(d.actor.accountId);
  if (sender === null) return;
  await context.ports.heir.message(heirId, {
    sender,
    message: { text, repoId: null },
    meantFor: d.retiredMentionId ?? context.entity.accountId,
    id,
  });
}

/** heir/handoff: one page, as many lines as one call carries or one message, then the next. */
async function handoff(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: HandoffMessage,
): Promise<void> {
  const context = access.context;
  const { sql, storage, entity } = context;
  if (entity.retiredAt === null) return;
  const t = context.ports.now();
  const rows = SlotsSql.unheard(sql, HANDOFF_PAGE);
  if (rows.length === 0) return;
  const done: string[] = [];
  try {
    const heir = await context.ports.heir.of(entity.accountId);
    // No one does: as with what's sent to it later, no one hears it.
    if (heir === null) return;
    const lines: Inbox.Delivery[] = [];
    let letter: Inbox.Delivery | undefined;
    for (const row of rows) {
      const made = deliveriesOf(context, row, heir.id, t);
      const first = made[0];
      if (first?.reason === "message") {
        // In its turn, after the lines before it.
        if (lines.length > 0) break;
        letter = first;
        done.push(row.key);
        break;
      }
      if (lines.length + made.length > Stream.MAX_EVENTS) break;
      lines.push(...made);
      done.push(row.key);
    }
    try {
      if (letter !== undefined) await passMessage(context, letter, heir.id);
      else if (lines.length > 0)
        await context.ports.heir.deliver(heir.id, { deliveries: lines });
    } catch (error) {
      if (!HeirOps.isFinal(error)) throw error;
      console.warn(
        "inbox: what a retired agent hadn't heard was refused",
        entity.accountId,
        error,
      );
    }
  } catch (error) {
    console.warn("inbox: handing on failed", entity.accountId, error);
    arm(context, message.failed + 1);
    return;
  }
  storage.transactionSync(() => {
    ThreadsOps.readKeys(context, done, t);
    arm(context);
  });
}

export type { HandoffMessage as Message };
export { arm, handoff, handoffPolicy as policy };
