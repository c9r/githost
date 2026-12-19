// The Inbox's timeline aspect: a message this Inbox takes is kept in the timeline of each agent at
// either end, at that agent's home Tenant (tenant/timeline/). keep() writes the copies to the outbox
// in the message's own transaction; timeline/send carries them, one home a turn.
//
// When the agent's session acknowledges a delivery that carried a message, hear() tells its home the
// same way, so its stream says when, and in which session, it heard each note.
//
// Bounds: one message makes at most two rows (the sender's home, if it's an agent, and this
// account's, if it's an agent); a `send` to five recipients is five messages, each in its own
// recipient's Inbox, so this Inbox writes at most two rows for any one request. timeline/send makes
// one call a turn (POST /timeline/messages, at most Timeline.MAX_RECORD messages of at most
// Timeline.MAX_TEXT bytes each, the message caps), and queues its successor while rows are left.
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Queue from "@githost/lib/queue";
import * as Timeline from "../../tenant/timeline/timeline.ts";
import type * as Ctx from "../inbox-context.ts";
import { SUCCESSOR, armMark, takeMark } from "../inbox-marks.ts";
import type * as Inbox from "../inbox.ts";
import * as TimelineSql from "./timeline-sql.ts";

/** timeline/send: carry one home's waiting copies. Must not be lost; 1 subrequest. */
interface SendMessage {
  readonly type: "timeline/send";
  /** The delay class that enqueued it (inbox-marks.ts). */
  readonly bit: number;
}

const sendMessage = (bit: number): SendMessage => ({
  type: "timeline/send",
  bit,
});

/** The class a message's keep arms under. */
const KEPT_BIT = 1;
/**
 * What drops a home's copies: it's gone (404, 410), or they won't fit (413, 422). Anything else,
 * a seal refused during a key rotation (401, 403) or a limit (429) among them, is asked again.
 */
const DROPPED: readonly number[] = [404, 410, 413, 422];
/** How long a home that didn't answer waits before it's asked again. */
const RETRY_MS = 60_000;

const sendPolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  why:
    "A message is kept in its agents' timelines only by this: lost, a supervisor reads a " +
    "conversation with a gap in it. A home that doesn't answer, or refuses for now, is asked again " +
    "after RETRY_MS; one that's gone (404, 410), or that they won't fit (413, 422), has its rows " +
    "dropped. Never thrown.",
  cost: 1,
  rows: { read: 40, written: 7 },
};

/** One message as it was taken, with where each end is homed. */
interface Kept {
  readonly id: string;
  readonly at: number;
  readonly from: {
    readonly id: number;
    readonly kind: Inbox.Sender["kind"];
    readonly home: number;
    /** The program a person sent it through (Inbox.Sender's via). */
    readonly via?: string | undefined;
  };
  readonly to: { readonly id: number; readonly home: number };
  readonly text: string;
  readonly session: string | null;
  /** Whether it steers its recipient: from a person, or an agent above it in its chain. */
  readonly steering: boolean;
}

/**
 * The copies of one message, for each end that's an agent, and the send armed. Call inside the
 * message's transaction. A message a person sent through their connector is that person's word
 * (the connector's id is theirs), kept as theirs: it belongs in the agent's stream like any other.
 */
function keep(context: Ctx.Context, k: Kept): void {
  const sql = context.sql;
  const toAgent = isAgentId(k.to.id);
  const toKind: Timeline.AccountKind = toAgent ? "agent" : "user";
  const fromKind: Timeline.AccountKind =
    k.from.kind === "agent" ? "agent" : "user";
  const base = {
    id: k.id,
    at: k.at,
    fromId: k.from.id,
    fromKind,
    toId: k.to.id,
    toKind,
    text: k.text,
    session: k.session,
    via: k.from.via ?? null,
  };
  let kept = false;
  if (k.from.kind === "agent") {
    TimelineSql.insertOut(sql, k.from.home, {
      kind: "message",
      recorded: {
        ...base,
        accountId: k.from.id,
        direction: "sent",
        steering: false,
      },
    });
    kept = true;
  }
  // A retired agent's Inbox keeps nothing (deliverIn): the heir's own Inbox keeps what it's passed.
  if (toAgent && context.entity.retiredAt === null) {
    TimelineSql.insertOut(sql, k.to.home, {
      kind: "message",
      recorded: {
        ...base,
        accountId: k.to.id,
        direction: "received",
        steering: k.steering,
      },
    });
    kept = true;
  }
  if (kept)
    armMark(sql, TimelineSql.SEND_MARK, k.at, KEPT_BIT, sendMessage(KEPT_BIT));
}

/**
 * The agent heard message `id` (its delivery was acknowledged): told to its home, after the
 * message's own copy, in the same outbox. Call inside the ack's transaction.
 */
function hear(context: Ctx.Context, home: number, heard: Timeline.Heard): void {
  TimelineSql.insertOut(context.sql, home, { kind: "heard", heard });
  armMark(
    context.sql,
    TimelineSql.SEND_MARK,
    heard.at,
    KEPT_BIT,
    sendMessage(KEPT_BIT),
  );
}

/** timeline/send: the oldest waiting home's copies, one call; the rest wait for the successor. */
async function send(
  access: Queue.ReceiveAccess<Ctx.Context>,
  message: SendMessage,
): Promise<void> {
  const context = access.context;
  const { sql, storage } = context;
  const now = context.ports.now();
  const batch = storage.transactionSync(() =>
    takeMark(sql, TimelineSql.SEND_MARK, message.bit, now, message) === "run"
      ? TimelineSql.selectBatch(sql, Timeline.MAX_RECORD)
      : null,
  );
  if (batch === null) return;
  let next = now;
  const messages = batch.rows.flatMap((r) =>
    r.out?.kind === "message" ? [r.out.recorded] : [],
  );
  const heard = batch.rows.flatMap((r) =>
    r.out?.kind === "heard" ? [r.out.heard] : [],
  );
  try {
    // Rows that don't fit go unsent; when none fits, there's nothing to ask the home.
    if (messages.length > 0 || heard.length > 0)
      await context.ports.tenant.recordMessages(batch.homeId, {
        messages,
        heard,
      });
    storage.transactionSync(() =>
      TimelineSql.deleteOut(
        sql,
        batch.rows.map((r) => r.seq),
      ),
    );
  } catch (error) {
    if (error instanceof HttpError && DROPPED.includes(error.status)) {
      // The home refused them (it's gone, or they don't fit): asking again won't change that.
      console.warn("inbox timeline: a home refused its copies", error);
      storage.transactionSync(() =>
        TimelineSql.deleteOut(
          sql,
          batch.rows.map((r) => r.seq),
        ),
      );
    } else {
      console.warn("inbox timeline: a home didn't answer", error);
      next = now + RETRY_MS;
    }
  }
  storage.transactionSync(() => {
    if (TimelineSql.anyOut(sql))
      armMark(
        sql,
        TimelineSql.SEND_MARK,
        next,
        SUCCESSOR,
        sendMessage(SUCCESSOR),
      );
  });
}

export type { Kept, SendMessage };
export { hear, keep, send, sendPolicy };
