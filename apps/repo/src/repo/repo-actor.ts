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
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "./repo.ts";
import * as RepoSql from "./repo-sql.ts";

interface RepoDeleteMessage {
  readonly type: "repo/delete";
}

interface RepoTransferMessage {
  readonly type: "repo/transfer";
  readonly generation: number;
}

type RepoMessage = RepoDeleteMessage | RepoTransferMessage;

/** The saga's own backoff: doubling from 2 s, up to an hour. */
const SAGA_FIRST_MS = 2_000;
const SAGA_MAX_MS = 3_600_000;

const sagaBackoff = (failures: number): number =>
  Math.min(SAGA_MAX_MS, SAGA_FIRST_MS * 2 ** Math.max(0, failures - 1));

/** How long the delete waits for the stream to ack its `deleted` event before looking again. */
const DRAIN_POLL_MS = 5_000;

const describe = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** Has the Tenant acked the stream through `seq`? (replication's cursor) */
function streamAcked(context: Repo.Context, seq: number): boolean {
  const row = context.sql
    .exec<{ acked: number }>(
      "SELECT acked FROM repo_event_cursor WHERE stream = 'tenant'",
    )
    .toArray()[0];
  return row !== undefined && row.acked >= seq;
}

/**
 * repo/delete: parts 1b to 6 after the request's tombstone. Forward-only: the client was told 204.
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
  try {
    if (!job.marked) {
      await context.ports.directory.markDeleting(job.repoId);
      RepoSql.markDeletionPart(context.sql, "marked");
    }
    if (!job.drained) {
      if (!streamAcked(context, job.lastSeq)) {
        again(DRAIN_POLL_MS);
        return;
      }
      RepoSql.markDeletionPart(context.sql, "drained");
    }
    const repo = context.entity;
    if (!job.uncounted) {
      await context.ports.tenant.settle(repo.tenantId, {
        repoId: job.repoId,
        id: `delete:${String(job.repoId)}`,
        bytes: 0,
        repos: -1,
      });
      RepoSql.markDeletionPart(context.sql, "uncounted");
    }
    if (!job.unlisted) {
      await context.ports.tenant.unlist(repo.tenantId, job.repoId);
      await context.ports.directory.release(job.repoId);
      RepoSql.markDeletionPart(context.sql, "unlisted");
    }
    // Part 5, the packs, is the packs aspect's (plat-pack): it releases them to the fork network's
    // ledger and its own collect deletes them after the grace. It joins here when it lands.
    if (!job.released) RepoSql.markDeletionPart(context.sql, "released");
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

/** Whether every part before the wipe is done: the Domain wipes the object after this drain. */
function deletionDone(context: Repo.Context): boolean {
  const job = RepoSql.selectDeletion(context.sql);
  return (
    job !== undefined &&
    job.marked &&
    job.drained &&
    job.uncounted &&
    job.unlisted &&
    job.released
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
};

/** repo/transfer: settle the old payer, move the directory row, settle the new payer's reservation. */
async function receiveRepoTransfer(
  context: Repo.Context,
  message: RepoTransferMessage,
): Promise<void> {
  const job = context.sql
    .exec<TransferRow>(
      "SELECT from_tenant AS fromTenant, to_id AS toId, to_tenant AS toTenant, reservation_id AS reservationId, " +
        "bytes, uncounted, relisted, settled, failures FROM repo_transfer WHERE generation = ?",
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
    if (job.uncounted === 0) {
      await context.ports.tenant.settle(job.fromTenant, {
        repoId,
        id: `transfer-out:${String(repoId)}:${String(message.generation)}`,
        bytes: -job.bytes,
        repos: -1,
      });
      mark("uncounted");
    }
    if (job.relisted === 0) {
      await context.ports.directory.move(repoId, job.toId, job.toTenant);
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

async function receiveRepoMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: RepoMessage,
): Promise<void> {
  switch (message.type) {
    case "repo/delete":
      return receiveRepoDelete(access.context);
    case "repo/transfer":
      return receiveRepoTransfer(access.context, message);
  }
}

const repoPolicies: Queue.Policies<RepoMessage> = {
  "repo/delete": {
    kind: "must-not-be-lost",
    why: "A tombstoned repository whose wipe is lost leaves rows and R2 objects nobody can reach. Scheduled: it waits on the stream's ack between parts.",
    cost: 3,
  },
  "repo/transfer": {
    kind: "must-not-be-lost",
    why: "Usage counted at both payers until it settles: losing it over-counts the old payer forever. Ordered after the move's transaction.",
    cost: 3,
  },
};

export type {
  RepoMessage as Message,
  RepoDeleteMessage as DeleteMessage,
  RepoTransferMessage as TransferMessage,
};
export {
  receiveRepoMessage as receive,
  deletionDone,
  repoPolicies as policies,
  sagaBackoff,
};
