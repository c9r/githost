// The releases aspect's queued work: releases/delete-objects, the R2 delete of assets whose rows a
// transaction removed (a deleted release's, a deleted asset, a dead upload replaced), one R2 call a
// message (R2's delete takes up to 1000 keys, and a release has at most MAX_ASSETS); and
// releases/settle, an asset's bytes counted to the owner's storage (or uncounted), one Tenant call
// a message, idempotent by its id. An asset's bytes count while its row exists: the reserve (which
// refuses past the plan) is settled as its row goes in, and uncounted as the row goes. And
// releases/expire-upload, scheduled STALE_UPLOAD_MS after a reserve: an upload that never completed
// (its client gone, its Worker ended) is removed then, its bytes uncounted and its R2 key deleted,
// so a dead upload holds none of the owner's storage for longer than that. No call of its own.
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import { MAX_ASSETS, STALE_UPLOAD_MS, assetKey } from "./releases.ts";
import * as ReleasesSql from "./releases-sql.ts";

/** The longest a failed delete waits before it's tried again. */
const RETRY_CAP_MS = 3600_000;

interface ReleasesDeleteObjectsMessage {
  readonly type: "releases/delete-objects";
  /** At most MAX_ASSETS R2 keys. */
  readonly keys: readonly string[];
  /** How many times this delete has failed before. */
  readonly failures: number;
}

interface ReleasesSettleMessage {
  readonly type: "releases/settle";
  /** The settle's id: a repeat is a no-op at the Tenant. */
  readonly id: string;
  /** The reserve this settles; absent for an uncount. */
  readonly reservationId?: string | undefined;
  /** Bytes counted (negative: uncounted). */
  readonly bytes: number;
  readonly failures: number;
}

interface ReleasesExpireUploadMessage {
  readonly type: "releases/expire-upload";
  readonly assetId: number;
}

type ReleasesMessage =
  | ReleasesDeleteObjectsMessage
  | ReleasesSettleMessage
  | ReleasesExpireUploadMessage;

/** Queue an upload's expiry, STALE_UPLOAD_MS after `now`, in the reserve's transaction. */
function enqueueExpireUpload(
  context: Repo.Context,
  assetId: number,
  now: number,
): void {
  const message: ReleasesExpireUploadMessage = {
    type: "releases/expire-upload",
    assetId,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now + STALE_UPLOAD_MS,
  });
}

/**
 * Remove the asset if it's still uploading and has been for STALE_UPLOAD_MS: its row, its count
 * in the owner's storage and its R2 bytes (both queued in this transaction). An upload that
 * completed, or was replaced or deleted, is left alone.
 */
function expireUpload(context: Repo.Context, assetId: number): void {
  const now = Date.now();
  context.storage.transactionSync(() => {
    const asset = ReleasesSql.selectAsset(context.sql, assetId);
    if (asset === undefined || asset.state !== "uploading") return;
    if (asset.updatedAt + STALE_UPLOAD_MS > now) {
      enqueueExpireUpload(context, assetId, asset.updatedAt);
      return;
    }
    ReleasesSql.deleteAsset(context.sql, assetId);
    enqueueSettle(
      context,
      "asset-gone:" + String(assetId),
      -asset.bytes,
      undefined,
      now,
    );
    enqueueDelete(context, [assetKey(asset.repoId, assetId)], now);
  });
}

/** Queue a settle of `bytes` (none when 0) to the owner's storage, in the caller's transaction. */
function enqueueSettle(
  context: Repo.Context,
  id: string,
  bytes: number,
  reservationId: string | undefined,
  now: number,
): void {
  if (bytes === 0 && reservationId === undefined) return;
  const message: ReleasesSettleMessage = {
    type: "releases/settle",
    id,
    ...(reservationId === undefined ? {} : { reservationId }),
    bytes,
    failures: 0,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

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
  if (message.type === "releases/expire-upload") {
    expireUpload(context, message.assetId);
    return;
  }
  try {
    if (message.type === "releases/settle") {
      const repo = context.entity;
      await context.ports.tenant.settle(repo.tenantId, {
        repoId: repo.repoId,
        id: message.id,
        ...(message.reservationId === undefined
          ? {}
          : { reservationId: message.reservationId }),
        bytes: message.bytes,
      });
    } else await context.env.packs.delete([...message.keys]);
  } catch (error) {
    console.error(message.type + " failed; queued again", error);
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
  "releases/expire-upload": {
    kind: "must-not-be-lost",
    why: "Removes an upload that never completed, STALE_UPLOAD_MS after its reserve, uncounting its bytes from the owner's storage. Lost, a dead upload would hold up to 2 GiB of the owner's plan for good.",
    cost: 0,
  },
  "releases/settle": {
    kind: "must-not-be-lost",
    why: "Counts an asset's bytes to the owner's storage, or uncounts them, after the transaction that added or removed its row (the Tenant isn't in it). Lost, the owner's storage would be wrong for good. Idempotent by id at the Tenant; its receiver never throws: a failed settle is queued again, backing off.",
    cost: 1,
  },
};

export type {
  ReleasesMessage as Message,
  ReleasesDeleteObjectsMessage as DeleteObjectsMessage,
  ReleasesSettleMessage as SettleMessage,
  ReleasesExpireUploadMessage as ExpireUploadMessage,
};
export {
  receiveReleasesMessage as receive,
  releasesPolicies as policies,
  enqueueDelete,
  enqueueExpireUpload,
  enqueueSettle,
};
