// The releases aspect's queued work: releases/delete-objects, the R2 delete of assets whose rows a
// transaction removed (a deleted release's, a deleted asset, a dead upload replaced). One R2 call a
// message: R2's delete takes up to 1000 keys, and a release has at most MAX_ASSETS.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import { MAX_ASSETS } from "./releases.ts";

/** The longest a failed delete waits before it's tried again. */
const RETRY_CAP_MS = 3600_000;

interface ReleasesDeleteObjectsMessage {
  readonly type: "releases/delete-objects";
  /** At most MAX_ASSETS R2 keys. */
  readonly keys: readonly string[];
  /** How many times this delete has failed before. */
  readonly failures: number;
}

type ReleasesMessage = ReleasesDeleteObjectsMessage;

/** Queue the R2 delete of `keys` (none: nothing queued), in the caller's transaction. */
function enqueueDelete(
  context: Repo.Context,
  keys: readonly string[],
  now: number,
): void {
  for (let i = 0; i < keys.length; i += MAX_ASSETS) {
    const message: ReleasesDeleteObjectsMessage = {
      type: "releases/delete-objects",
      keys: keys.slice(i, i + MAX_ASSETS),
      failures: 0,
    };
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now,
    });
  }
}

/**
 * Delete the keys from R2 (deleting a missing key succeeds, so a rerun is harmless). A failure never
 * throws: the same keys are queued again later, backing off to RETRY_CAP_MS, so bytes whose rows
 * are gone are never left behind for good.
 */
async function receiveReleasesMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: ReleasesMessage,
): Promise<void> {
  const { context } = receive;
  try {
    await context.env.packs.delete([...message.keys]);
  } catch (error) {
    console.error("releases/delete-objects failed; queued again", error);
    const failures = message.failures + 1;
    QueueSql.enqueue(
      context.sql,
      { ...message, failures },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled:
          Date.now() +
          Math.min(RETRY_CAP_MS, 2_000 * 2 ** Math.min(failures, 20)),
      },
    );
  }
}

const releasesPolicies: Queue.Policies<ReleasesMessage> = {
  "releases/delete-objects": {
    kind: "must-not-be-lost",
    why: "Deletes the R2 bytes of assets whose rows are gone, after the transaction that removed them (R2 isn't in it). Lost, the bytes would stay in the bucket for good. Its receiver never throws: a failed delete queues the same keys again, backing off.",
    cost: 1,
  },
};

export type {
  ReleasesMessage as Message,
  ReleasesDeleteObjectsMessage as DeleteObjectsMessage,
};
export {
  receiveReleasesMessage as receive,
  releasesPolicies as policies,
  enqueueDelete,
};
