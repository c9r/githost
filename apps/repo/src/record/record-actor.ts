// The record aspect's actor messages (queue.ts's conventions): record/compute, one record pass;
// record/feed, one step of the decision feed (record-feed.ts); and record/close, "Closes #n" for
// issue files (issues-closing.ts queues it, RecordWrites.closeFiles commits it).
// Armed by a branch update (RecordOps.refsMoved) through the aspect's mark, so a burst of pushes is
// one pass, and by a pass that leaves work (a rebuild's next page, the first build's catch-up diff,
// refs that moved meanwhile).
import * as ActsSql from "../acts/acts-sql.ts";
import type * as Acts from "../acts/acts.ts";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { canStill } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as RecordBears from "./record-bears.ts";
import * as RecordEvents from "./record-events.ts";
import * as RecordFeed from "./record-feed.ts";
import * as RecordOps from "./record-ops.ts";
import * as RecordWrites from "./record-writes.ts";
import type * as Record_ from "./record.ts";

interface RecordComputeMessage {
  readonly type: "record/compute";
}

interface RecordFeedMessage {
  readonly type: "record/feed";
}

/** One step of carrying decided decisions to the repositories they bear on (record-bears.ts). */
interface RecordBearsMessage {
  readonly type: "record/bears";
}

/** Issue files a push or a merge closes, at most CLOSE_BATCH, as whoever pushed or merged. */
interface RecordCloseMessage extends Record_.CloseFiles {
  readonly type: "record/close";
  readonly by: Repo.Actor;
  /** The closer's grant version as they pushed or merged, for an agent; absent in older messages. */
  readonly grantVersion?: number | null | undefined;
  /** Failed attempts so far: the job retries itself, backing off, CLOSE_TRIES in all. */
  readonly tries: number;
}

type RecordMessage =
  | RecordComputeMessage
  | RecordFeedMessage
  | RecordBearsMessage
  | RecordEvents.Message
  | RecordCloseMessage;

/** Attempts a close job makes before it's dropped, logged; the first retry a minute on, doubling. */
const CLOSE_TRIES = 6;
const CLOSE_RETRY_MS = 60_000;

/**
 * record/close: the closer judged as they stand now (canStill: role, grant, the default branch's
 * protection and path grants), then one commit. Never throws: a refusal (the closer may not write
 * there) is logged and dropped, as the gateway's was; a failure that may pass (the engine, a
 * file or the branch moving meanwhile) is tried again later by a copy of itself, CLOSE_TRIES in all.
 */
async function receiveClose(
  access: Repo.ContextAccess,
  message: RecordCloseMessage,
): Promise<void> {
  const { context } = access;
  try {
    const answer = await canStill(
      access,
      ActsSql.select(context.sql, message.act),
      "contents:write",
      {},
      [],
      message.grantVersion ?? null,
    );
    await RecordWrites.closeFiles(access, answer, message, Date.now());
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    const refused =
      error instanceof HttpError && error.status < 500 && error.status !== 409;
    if (refused || message.tries + 1 >= CLOSE_TRIES) {
      console.error(
        "record/close: issue files " +
          message.numbers.join(", ") +
          " left open: " +
          why,
      );
      return;
    }
    QueueSql.enqueue(
      context.sql,
      { ...message, tries: message.tries + 1 } satisfies RecordCloseMessage,
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + CLOSE_RETRY_MS * 2 ** message.tries,
      },
    );
  }
}

function receiveRecordMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: RecordMessage,
): Promise<void> {
  const access = {
    context: receive.context,
    claims: undefined,
    iss: undefined,
  };
  switch (message.type) {
    case "record/compute":
      return RecordOps.compute(access, Date.now());
    case "record/feed":
      return RecordFeed.step(access, Date.now());
    case "record/bears":
      return RecordBears.step(access, Date.now());
    case "record/events":
      return RecordEvents.receive(receive.context, message);
    case "record/close":
      return receiveClose(access, message);
  }
}

const recordPolicies: Queue.Policies<RecordMessage> = {
  "record/compute": {
    kind: "may-be-dropped",
    why: "A derived index, rebuilt from git: a lost pass leaves the record at its last tip until the next branch update arms another (a mark older than a minute is taken as lost and replaced). The engine's record pass 1; a directory batch for the logins authors and @names name 1, and for the owner's agents of bare @names 1.",
    cost: 3,
  },
  "record/feed": {
    kind: "may-be-dropped",
    why: "The marks it reads stay until a step tells them: a lost step leaves them for the next pass that marks a decision to arm again (a mark older than a minute is taken as lost and replaced). One directory batch for the `for:` names of at most FEED_PATHS decisions 1, and for the owner's agents of bare names 1; the Inbox deliveries go through the outbox.",
    cost: 2,
  },
  ...RecordBears.policies,
  "record/events": {
    kind: "must-not-be-lost",
    why: "What a push did to issue files, as issues' events, queued by the pass that found it and recorded off it, a bounded number a message. Lost, webhooks and hooks would never hear of those issues. Local SQL in one transaction: it records all of them or none.",
    cost: 0,
  },
  "record/close": {
    kind: "must-not-be-lost",
    why: '"Closes #n" for issue files, queued by the closing pass (issues/closes) in its transaction: a commit as the closer, which can\'t be made there. Lost, the issue files would stay open. The receiver never throws: a refusal is logged and dropped, a failure that may pass is retried by a copy of itself, backing off, CLOSE_TRIES in all.',
    // canStill's role, then the login, the files' read and their commit.
    cost: 1 + RecordWrites.CLOSE_CALLS,
  },
};

export type { RecordCloseMessage as CloseMessage, RecordMessage as Message };
export {
  CLOSE_TRIES,
  receiveRecordMessage as receive,
  recordPolicies as policies,
};
