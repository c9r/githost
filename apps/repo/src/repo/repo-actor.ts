// The repo aspect's messages: the delete and transfer sagas (program notebooks/repo-domain-sagas.md).
// Each is one message pointing at its job row, must not be lost, and never lets a throw out: a failed
// step is recorded on the row and the message reschedules itself with backoff, doubling from 2 s up
// to an hour. Each step's flag is set in the transaction after its call answers, so a death between
// the answer and the write reruns the call, and every receiver is idempotent.
//
// Interleaving
// - await on each step's call (directory, Tenant): requests run meanwhile, and every route's gate
//   answers not-found on the tombstone, so nothing writes. After: the job row is re-read before the
//   next step.
// - The wipe (deleteAll) is last, after every external resource is gone (backend-domain).
import * as AuditActs from "../audit/audit-acts.ts";
import * as AuditSql from "@githost/lib/audit-sql";
import * as KeysTold from "../keys/keys-told.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as ForksOps from "../forks/forks-ops.ts";
import * as ImportsOps from "../imports/imports-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import { BEACON_MAX_AGE_S } from "./beacon-port.ts";
import type * as Repo from "./repo.ts";
import * as RepoOps from "./repo-ops.ts";
import * as RepoSql from "./repo-sql.ts";
import * as WikiTell from "../wiki/wiki-tell.ts";

interface RepoDeleteMessage {
  readonly type: "repo/delete";
}

interface RepoPurgeMessage {
  readonly type: "repo/purge";
}

interface RepoRestoreMessage {
  readonly type: "repo/restore";
}

interface RepoTransferMessage {
  readonly type: "repo/transfer";
  readonly generation: number;
}

/**
 * repo/beacon-purge: a change that stops a stranger reading the repository at a name the beacon
 * may have kept (made not public, renamed, transferred, deleted), enqueued in that change's
 * transaction. `since`: when it was made; past the beacon's max-age every kept answer has expired.
 */
interface RepoBeaconPurgeMessage {
  readonly type: "repo/beacon-purge";
  readonly since: number;
  readonly attempt: number;
  /** Whose answers: its wiki's, or its own when there's none. */
  readonly repoId?: number;
}

type RepoMessage =
  | RepoBeaconPurgeMessage
  | RepoDeleteMessage
  | RepoPurgeMessage
  | RepoRestoreMessage
  | RepoTransferMessage;

/** The saga's own backoff: doubling from 2 s, up to an hour. */
const SAGA_FIRST_MS = 2_000;
const SAGA_MAX_MS = 3_600_000;

const sagaBackoff = (failures: number): number =>
  Math.min(SAGA_MAX_MS, SAGA_FIRST_MS * 2 ** Math.max(0, failures - 1));

/** How long the delete waits for the stream to ack its `deleted` event before looking again. */
const DRAIN_POLL_MS = 5_000;

const describe = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/**
 * repo/delete: the window's parts after the request's tombstone (the directory row deleted, the
 * stream drained, the slot uncounted); then, once a purge began, the purge's (the stream drained of
 * `purged` and the audit log's copies, the Tenant's rows, the directory row and its name, the packs). Forward-only: the client
 * was told 204 (or 202).
 */
async function receiveRepoDelete(context: Repo.Context): Promise<void> {
  const job = RepoSql.selectDeletion(context.sql);
  if (job === undefined) return;
  const again = (delayMs: number): void => {
    QueueSql.enqueue(
      context.sql,
      { type: "repo/delete" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: Date.now() + delayMs },
    );
  };
  const repo = context.entity;
  try {
    if (!job.marked) {
      await context.ports.directory.markDeleted(job.repoId, job.byId);
      RepoSql.markDeletionPart(context.sql, "marked");
    }
    if (!job.drained) {
      if (!ReplicationOps.drained(context)) {
        again(DRAIN_POLL_MS);
        return;
      }
      RepoSql.markDeletionPart(context.sql, "drained");
    }
    if (!job.uncounted) {
      await context.ports.tenant.settle(repo.tenantId, {
        repoId: job.repoId,
        id: `delete:${String(job.repoId)}:${String(job.startedAt)}`,
        bytes: 0,
        repos: -1,
      });
      RepoSql.markDeletionPart(context.sql, "uncounted");
    }
    // The window: restorable until the purge begins (repo/purge, or an admin's POST /purge).
    if (job.purgedAt === null) return;
    if (!job.purgeDrained) {
      if (!ReplicationOps.drained(context)) {
        again(DRAIN_POLL_MS);
        return;
      }
      RepoSql.markDeletionPart(context.sql, "purge_drained");
    }
    if (!job.unlisted) {
      // The audit log goes with this object: first every copy of it reaches the owner's Tenant.
      if (!AuditSql.drained(context.sql)) {
        again(DRAIN_POLL_MS);
        return;
      }
      // Its storage stops counting here, with the purge and not the 15 minutes later its packs go.
      await context.ports.tenant.settle(repo.tenantId, {
        repoId: job.repoId,
        id: `purge:${String(job.repoId)}:${String(job.startedAt)}`,
        bytes: 0,
        gone: true,
      });
      if (!(await KeysTold.tellPurged(context, job.cause))) {
        again(DRAIN_POLL_MS);
        return;
      }
      await context.ports.tenant.unlist(repo.tenantId, job.repoId, job.cause);
      RepoSql.markDeletionPart(context.sql, "unlisted");
    }
    // Part 5: the name, the open imports, then the packs.
    if (!job.released) {
      // Its wiki purges itself, told before the directory forgets which it is.
      await WikiTell.purge(context);
      await context.ports.directory.release(job.repoId);
      RepoSql.markDeletionPart(context.sql, "released");
    }
    // Open imports (≤ MAX_OPEN_IMPORTS): their uploads aborted, their objects deleted. Idempotent:
    // each ends with its row, so a retried step ends only what's left.
    await ImportsOps.purgeAll(context);
    // The packs (the packs aspect's): every object under the repository's prefix deleted once no
    // fetch can still be reading it, a page per step. Only after the purge began: a restorable
    // repository keeps its packs through its window.
    if (!PacksActor.purged(context)) {
      // The bases its pulls head from borrow its packs first (forks/head-gone, which may be held).
      if (ForksOps.telling(context)) {
        again(DRAIN_POLL_MS);
        return;
      }
      const step = await PacksActor.purgeStep(
        context,
        job.purgedAt,
        Date.now(),
      );
      if (step !== "done") {
        again(step);
        return;
      }
    }
  } catch (error) {
    const failures = RepoSql.failDeletion(context.sql, describe(error));
    console.warn(
      `repo/delete r${String(job.repoId)}: ${describe(error)} (failure ${String(failures)})`,
    );
    again(sagaBackoff(failures));
    return;
  }
  // Part 6, the wipe, is the Domain's, after the drain: it deletes everything, the queue included,
  // so it can't run inside a message the drain still has to ack (repo-domain.ts, alarm).
}

/**
 * repo/purge, scheduled at the window's end: the purge begins, unless a restore ended the deletion
 * or an admin's purge began it. A purge message from an earlier deletion (restored, then deleted
 * again) finds the newer window not yet over and waits for it.
 */
function receiveRepoPurge(context: Repo.Context): Promise<void> {
  const job = RepoSql.selectDeletion(context.sql);
  if (job === undefined || job.purgedAt !== null) return Promise.resolve();
  const now = Date.now();
  if (now < job.restorableUntil) {
    QueueSql.enqueue(
      context.sql,
      { type: "repo/purge" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: job.restorableUntil },
    );
    return Promise.resolve();
  }
  AuditActs.byNobody(
    context,
    { now, from: { act: job.cause?.act ?? null, why: "window-ended" } },
    () => RepoOps.beginPurge(context, null, now),
  );
  return Promise.resolve();
}

/** repo/restore: the directory row back to ready, then the payer's reservation settled as the slot. */
async function receiveRepoRestore(context: Repo.Context): Promise<void> {
  const job = RepoSql.selectRestore(context.sql);
  if (job === undefined) return;
  const repo = context.entity;
  try {
    if (!job.relisted) {
      await context.ports.directory.restore(repo.repoId);
      RepoSql.markRestorePart(context.sql, "relisted");
    }
    if (!job.settled) {
      await context.ports.tenant.settle(repo.tenantId, {
        repoId: repo.repoId,
        id: `restore:${job.reservationId}`,
        reservationId: job.reservationId,
        bytes: 0,
        repos: 1,
      });
      RepoSql.markRestorePart(context.sql, "settled");
    }
    RepoSql.deleteRestore(context.sql);
  } catch (error) {
    const failures = RepoSql.failRestore(context.sql, describe(error));
    console.warn(
      `repo/restore r${String(repo.repoId)}: ${describe(error)} (failure ${String(failures)})`,
    );
    QueueSql.enqueue(
      context.sql,
      { type: "repo/restore" },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + sagaBackoff(failures),
      },
    );
  }
}

/** Whether every part before the wipe is done: the Domain wipes the object after this drain. */
function deletionDone(context: Repo.Context): boolean {
  const job = RepoSql.selectDeletion(context.sql);
  return (
    job !== undefined &&
    job.purgedAt !== null &&
    job.marked &&
    job.drained &&
    job.uncounted &&
    job.purgeDrained &&
    job.unlisted &&
    job.released &&
    PacksActor.purged(context)
  );
}

/** The transfer saga's job row, as the receiver reads it. */
type TransferRow = {
  readonly fromTenant: number;
  readonly toId: number;
  readonly toTenant: number;
  readonly reservationId: string;
  readonly bytes: number;
  readonly uncounted: number;
  readonly relisted: number;
  readonly settled: number;
  readonly failures: number;
  readonly cause: string | null;
};

/**
 * repo/transfer: end what its keys' users were given, settle the old payer, list the directory row at the owner this object holds now
 * (POST /transfer moved it already; this converges a raced or interrupted move), settle the new
 * payer's reservation. Within one payer only the relist runs.
 */
async function receiveRepoTransfer(
  context: Repo.Context,
  message: RepoTransferMessage,
): Promise<void> {
  const job = context.sql
    .exec<TransferRow>(
      "SELECT from_tenant AS fromTenant, to_id AS toId, to_tenant AS toTenant, reservation_id AS reservationId, " +
        "bytes, uncounted, relisted, settled, failures, cause FROM repo_transfer WHERE generation = ?",
      message.generation,
    )
    .toArray()[0];
  if (job === undefined) return;
  const repoId = context.entity.repoId;
  const mark = (part: "uncounted" | "relisted" | "settled"): void => {
    // The column name comes from the closed union above, never from input.
    context.sql.exec(
      `UPDATE repo_transfer SET ${part} = 1, last_error = NULL WHERE generation = ?`,
      message.generation,
    );
  };
  try {
    await KeysTold.tellMoved(context, RepoSql.causeOf(job.cause));
    if (job.uncounted === 0) {
      await context.ports.tenant.settle(job.fromTenant, {
        repoId,
        id: `transfer-out:${String(repoId)}:${String(message.generation)}`,
        bytes: -job.bytes,
        repos: -1,
        gone: true,
      });
      mark("uncounted");
    }
    if (job.relisted === 0) {
      const { ownerId, tenantId } = context.entity;
      const moved = await context.ports.directory.move(
        repoId,
        ownerId,
        tenantId,
      );
      // Nothing to retry: the owner this object holds has the name taken or is gone. Kept on the
      // row for whoever reads it; the object stays reachable by id.
      if (moved !== "moved")
        console.error(
          "repo/transfer: relisting",
          repoId,
          "at owner",
          ownerId,
          moved,
        );
      mark("relisted");
    }
    if (job.settled === 0) {
      await context.ports.tenant.settle(job.toTenant, {
        repoId,
        id: `transfer-in:${String(repoId)}:${String(message.generation)}`,
        reservationId: job.reservationId,
        bytes: job.bytes,
        repos: 1,
      });
      mark("settled");
    }
    context.sql.exec(
      "DELETE FROM repo_transfer WHERE generation = ?",
      message.generation,
    );
  } catch (error) {
    const failures = context.sql
      .exec<{ failures: number }>(
        "UPDATE repo_transfer SET failures = failures + 1, last_error = ? WHERE generation = ? RETURNING failures",
        describe(error),
        message.generation,
      )
      .one().failures;
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Date.now() + sagaBackoff(failures),
    });
  }
}

/** A refused purge's retry: doubling from 2 s, as the sagas'. */
const purgeBackoff = (attempt: number): number =>
  SAGA_FIRST_MS * 2 ** Math.max(0, attempt);

/**
 * repo/beacon-purge: the beacon's tag purged in every tier. Refused (the account's purge rate) or
 * failed, it reschedules itself with backoff while a kept answer could still be live, then stops:
 * past BEACON_MAX_AGE_S since the change, the max-age has already done the purge's work.
 */
async function receiveBeaconPurge(
  context: Repo.Context,
  message: RepoBeaconPurgeMessage,
): Promise<void> {
  const repoId = message.repoId ?? context.entity.repoId;
  let ok: boolean;
  try {
    ok = await context.ports.beacon.purge(repoId);
  } catch (error) {
    console.warn(`repo/beacon-purge r${String(repoId)}: ${describe(error)}`);
    ok = false;
  }
  if (ok) return;
  const at = Date.now() + purgeBackoff(message.attempt);
  if (at >= message.since + BEACON_MAX_AGE_S * 1000) {
    console.error(
      `repo/beacon-purge r${String(repoId)}: refused until the beacon's max-age ran out`,
    );
    return;
  }
  QueueSql.enqueue(
    context.sql,
    { ...message, attempt: message.attempt + 1 },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

async function receiveRepoMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: RepoMessage,
): Promise<void> {
  switch (message.type) {
    case "repo/beacon-purge":
      return receiveBeaconPurge(access.context, message);
    case "repo/delete":
      return receiveRepoDelete(access.context);
    case "repo/purge":
      return receiveRepoPurge(access.context);
    case "repo/restore":
      return receiveRepoRestore(access.context);
    case "repo/transfer":
      return receiveRepoTransfer(access.context, message);
    default:
      return Queue.unknownMessage(message);
  }
}

const repoPolicies: Queue.Policies<RepoMessage> = {
  "repo/beacon-purge": {
    kind: "must-not-be-lost",
    why: "Lost, a repository made private stays \"public\" in the beacon's tiers until its max-age runs out. Queued so a refused purge (the account's purge rate) retries after the change commits, without holding the request.",
    cost: 1,
  },
  "repo/delete": {
    kind: "must-not-be-lost",
    why: "A tombstoned repository whose wipe is lost leaves rows and R2 objects nobody can reach. Scheduled: it waits on the stream's ack between parts. Its costliest step is the purge's last parts in one go: its usage, its keys, unlist, its wiki found, its wiki told and release (1 each), then a pack page's list, the network ledger's release and the delete (3).",
    cost: 9,
  },
  "repo/purge": {
    kind: "must-not-be-lost",
    why: "The window's end: lost, a deleted repository is never purged, its name held and its storage kept forever.",
    cost: 0,
  },
  "repo/restore": {
    kind: "must-not-be-lost",
    why: "A restored repository whose directory row stays deleted can't be found by name, and its payer's reservation never becomes its slot.",
    cost: 2,
  },
  "repo/transfer": {
    kind: "must-not-be-lost",
    why: "Usage counted at both payers until it settles: losing it over-counts the old payer forever. Ordered after the move's transaction.",
    cost: 3,
  },
};

export type {
  RepoBeaconPurgeMessage as BeaconPurgeMessage,
  RepoMessage as Message,
  RepoDeleteMessage as DeleteMessage,
  RepoPurgeMessage as PurgeMessage,
  RepoRestoreMessage as RestoreMessage,
  RepoTransferMessage as TransferMessage,
};
export {
  receiveRepoMessage as receive,
  deletionDone,
  repoPolicies as policies,
  sagaBackoff,
};
