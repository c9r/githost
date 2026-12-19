// The pack aspect's messages (backend-actor): a push's two continuations, both must-not-be-lost.
// - packs/receive-expire, scheduled at a receive's expiry: a push RepoService never committed (it
//   died, or the client hung up) releases its reservation, and its pack, if the engine stored one,
//   is garbage. A receive committed first is gone, and the message does nothing.
// - packs/settle: the Tenant's usage settled for one reservation (idempotent by its id there): the
//   bytes a push added, or 0 to release what it reserved; or a create's repository slot, counted.
//   Enqueued in the transaction that decided it, so a settle is never lost and never sent for an
//   undecided write. A failed call schedules its own retry, doubling from 2 s up to an hour.
// - packs/repack and packs/swap: a Container job's start and end (jobs-ops.ts).
// - packs/reclaim: reclaim's scan or rewrite, started as a Container job (reclaim-ops.ts).
// - packs/revive: the engine asked to lift a put-back pack's tombstone, then the pack listed (reclaim-ops.ts).
// - packs/index: code search's index build, started as a Container job (search/search-ops.ts).
// - packs/commits: a step of commit search's walk, one engine log page (search/commits-ops.ts).
// - packs/mirror: the mirror's push (mirror-ops.ts).
// - packs/collect: garbage packs deleted from R2 past their grace, a page at a time (collect-ops.ts).
// - packs/orphans: packs a job stored and never listed, found a page at a time (orphans-ops.ts).
import * as ForksSql from "../forks/forks-sql.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Repo from "../repo/repo.ts";
import { storageKey } from "../git/git-fetch.ts";
import type * as Jobs from "./jobs.ts";
import * as JobsOps from "./jobs-ops.ts";
import * as PacksSql from "./packs-sql.ts";
import * as CheckOps from "./check-ops.ts";
import * as CoverOps from "./cover-ops.ts";
import * as CollectOps from "./collect-ops.ts";
import * as OrphansOps from "./orphans-ops.ts";
import * as ReclaimOps from "./reclaim-ops.ts";
import * as RemovalOps from "./removal-ops.ts";
import * as CommitsOps from "../search/commits-ops.ts";
import * as SearchOps from "../search/search-ops.ts";
import type * as Mirror from "../mirror/mirror.ts";
import * as MirrorOps from "../mirror/mirror-ops.ts";

interface PacksReceiveExpireMessage {
  readonly type: "packs/receive-expire";
  readonly id: string;
}

interface PacksSettleMessage {
  readonly type: "packs/settle";
  /** The settle's id at the Tenant, which makes a repeat a no-op: `receive:<id>`, `create:<repoId>`. */
  readonly id: string;
  readonly reservationId: string;
  /** What the push added to the repository; 0 releases the reservation. */
  readonly bytes: number;
  /**
   * 1: a create's slot, counted however late this runs (the Tenant drops an expired reservation,
   * and with it the slot it held). Absent: the reservation's own.
   */
  readonly repos?: 1 | undefined;
  /** Failed calls so far: the next waits twice as long. */
  readonly failures: number;
}

type PacksMessage =
  | PacksReceiveExpireMessage
  | PacksSettleMessage
  | CheckOps.CheckMessage
  | CoverOps.CoverMessage
  | CoverOps.CoverSwapMessage
  | CoverOps.CoverReachMessage
  | RemovalOps.RemovalMessage
  | Mirror.MirrorMessage
  | CollectOps.CollectMessage
  | OrphansOps.OrphansMessage
  | Jobs.CommitsMessage
  | Jobs.IndexMessage
  | Jobs.ReclaimMessage
  | ReclaimOps.ReviveMessage
  | Jobs.RepackMessage
  | Jobs.SwapMessage;

const SETTLE_FIRST_MS = 2_000;
const SETTLE_MAX_MS = 3_600_000;

/** Settle a reservation by `id`: in the caller's transaction, beside the write that decided it. */
function enqueueSettleOf(
  sql: SqlStorage,
  id: string,
  reservationId: string,
  bytes: number,
  repos?: 1,
): void {
  QueueSql.enqueue<PacksSettleMessage>(
    sql,
    { type: "packs/settle", id, reservationId, bytes, repos, failures: 0 },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** Settle a receive: the bytes it added, or 0 to release what it reserved. */
function enqueueSettle(
  context: Repo.Context,
  receive: PacksSql.Receive,
  bytes: number,
): void {
  enqueueSettleOf(
    context.sql,
    "receive:" + receive.id,
    receive.reservation,
    bytes,
  );
}

/** End a receive no commit applied: its reservation released, its pack (if stored) garbage. In the caller's transaction. */
function expireReceive(
  context: Repo.Context,
  receive: PacksSql.Receive,
  reason: string,
  now: number,
): void {
  PacksSql.insertGarbage(context.sql, receive.packKey, reason, now);
  enqueueSettle(context, receive, 0);
}

async function receiveExpire(
  context: Repo.Context,
  message: PacksReceiveExpireMessage,
): Promise<void> {
  const receive = context.storage.transactionSync(() => {
    const taken = PacksSql.takeReceive(context.sql, message.id);
    if (taken !== undefined)
      expireReceive(context, taken, "receive expired", Date.now());
    return taken;
  });
  // A staged push's upload, which the receive owned (push-via-r2.md): a push its client left mid-pack
  // never reached RepoService's own abort, which went with the cancelled invocation. One completed
  // already answers an error: nothing left to end.
  const uploadId = receive?.uploadId ?? null;
  if (receive === undefined || uploadId === null) return;
  try {
    await context.env.packs
      .resumeMultipartUpload(`packs/${receive.packKey}`, uploadId)
      .abort();
  } catch (error) {
    console.log(
      `packs/receive-expire ${receive.packKey}: upload ${uploadId} not aborted (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

async function receiveSettle(
  context: Repo.Context,
  message: PacksSettleMessage,
): Promise<void> {
  const repo = context.entity;
  try {
    await context.ports.tenant.settle(repo.tenantId, {
      repoId: repo.repoId,
      id: message.id,
      reservationId: message.reservationId,
      bytes: message.bytes,
      repos: message.repos,
    });
  } catch (error) {
    const failures = message.failures + 1;
    console.warn(
      `packs/settle r${String(repo.repoId)} ${message.id}: ${error instanceof Error ? error.message : String(error)} (failure ${String(failures)})`,
    );
    QueueSql.enqueue<PacksSettleMessage>(
      context.sql,
      { ...message, failures },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled:
          Date.now() +
          Math.min(SETTLE_MAX_MS, SETTLE_FIRST_MS * 2 ** (failures - 1)),
      },
    );
  }
}

async function receivePacksMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: PacksMessage,
): Promise<void> {
  switch (message.type) {
    case "packs/receive-expire":
      return receiveExpire(access.context, message);
    case "packs/settle":
      return receiveSettle(access.context, message);
    case "packs/repack":
      return JobsOps.repack(access.context);
    case "packs/reclaim":
      return ReclaimOps.reclaim(access.context);
    case "packs/revive":
      return ReclaimOps.revive(access.context, message);
    case "packs/index":
      return SearchOps.index(access.context);
    case "packs/check":
      return CheckOps.start(access.context, message);
    case "packs/cover":
      return CoverOps.start(access.context, message);
    case "packs/cover-swap":
      CoverOps.swap(access.context, message);
      return;
    case "packs/cover-reach":
      return CoverOps.reach(access.context, message);
    case "packs/removal":
      return RemovalOps.look(access.context, message);
    case "packs/mirror":
      return MirrorOps.start(access.context);
    case "packs/commits":
      return CommitsOps.walk(access.context);
    case "packs/collect":
      return CollectOps.collect(access.context);
    case "packs/orphans":
      return OrphansOps.sweep(access.context);
    case "packs/swap":
      return JobsOps.swap(access.context, message);
    default:
      return Queue.unknownMessage(message);
  }
}

/** Whether a Domain message is this aspect's: its type's prefix. */
function isPacksMessage(message: Queue.Message): message is PacksMessage {
  return message.type.startsWith("packs/");
}

/**
 * After a purge begins, how long its packs stay: a fetch planned just before can still be reading
 * them (the gateway's PACK_GRACE_MS).
 */
const PURGE_GRACE_MS = 15 * 60_000;

/**
 * The deletion saga's packs, after the name (repo-actor.ts): every object stored under the repository's prefix
 * deleted, live packs, garbage and orphans alike, by listing R2 rather than trusting the tables.
 * One page per step: EngineService list, then delete of what it listed, 2 subrequests, under a
 * job grant that writes this prefix only. Answers "done" once a list comes back empty, recorded
 * (`purged`), or the delay before the next step: the rest of the grace from `purgedAt`, or 0 for
 * the next page. A failed call throws, and the saga backs off.
 *
 * A repository in a fork network (forks.md) releases each page to the network's ledger first, and
 * deletes only what the ledger answers no one holds: a pack a fork still borrows stays, an orphan
 * the ledger deletes with its last borrow. Kept keys stay listed, so its listing pages on by cursor
 * (`purge-cursor`) and ends at the last page. 3 subrequests a step, and the step that finds its
 * code search segments gone (`search-purged`) one more, as does the step that finds its flights' parts
 * gone (`flights-purged`).
 */
async function purgeStep(
  context: Repo.Context,
  purgedAt: number,
  now: number,
): Promise<number | "done"> {
  if (PacksSql.selectPurged(context.sql)) return "done";
  const after = purgedAt + PURGE_GRACE_MS;
  if (now < after) return after - now;
  const repo = storageKey(context.entity.repoId);
  // Its code search segments first, a page a step (2 subrequests): no fork borrows them.
  if (PacksSql.selectCount(context.sql, "search-purged") === 0) {
    const segments = await context.ports.engine.listPacks(repo, null, "search");
    if (segments.objects.length > 0) {
      await context.ports.engine.deletePacks(
        repo,
        segments.objects.map((o) => o.key),
      );
      return 0;
    }
    PacksSql.setCount(context.sql, "search-purged", 1);
  }
  // Its flights' parts (clone-via-r2.md), a page a step (2 subrequests): a clone being followed
  // when the purge began is long over by now (PURGE_GRACE_MS), and no fork reads another's flight.
  // R2's lifecycle rule on flights/ would take them within a day; the purge doesn't wait for it.
  if (PacksSql.selectCount(context.sql, "flights-purged") === 0) {
    const parts = await context.ports.engine.listPacks(repo, null, "flights");
    if (parts.objects.length > 0) {
      await context.ports.engine.deletePacks(
        repo,
        parts.objects.map((o) => o.key),
      );
      return 0;
    }
    PacksSql.setCount(context.sql, "flights-purged", 1);
  }
  const networkId = ForksSql.selectNetwork(context.sql);
  if (networkId !== undefined && PacksSql.selectOwnPurged(context.sql))
    return releaseBorrowedStep(context, networkId, repo);
  const page = await context.ports.engine.listPacks(
    repo,
    networkId === undefined ? null : PacksSql.selectPurgeCursor(context.sql),
  );
  if (page.objects.length === 0) return ownDone(context, networkId, repo);
  const keys = page.objects.map((o) => o.key);
  const deletable =
    networkId === undefined
      ? keys
      : await context.ports.forks.release(
          networkId,
          context.entity.repoId,
          keys,
        );
  if (deletable.length > 0)
    await context.ports.engine.deletePacks(repo, deletable);
  if (networkId === undefined) return 0;
  if (page.cursor === null) return ownDone(context, networkId, repo);
  PacksSql.setPurgeCursor(context.sql, page.cursor);
  return 0;
}

/** One owner's borrowed keys: those listed here first, then those held for a deleted head's pulls. */
function nextBorrowed(
  context: Repo.Context,
  repo: string,
  limit: number,
): string[] {
  const listed = PacksSql.selectBorrowed(context.sql, repo + "/", limit);
  return listed.length > 0 ? listed : ForksSql.selectHeld(context.sql, limit);
}

/** The own prefix is done: a purge that borrowed goes on to release what it did; any other is done. */
function ownDone(
  context: Repo.Context,
  networkId: number | undefined,
  repo: string,
): number | "done" {
  if (networkId === undefined || nextBorrowed(context, repo, 1).length === 0) {
    PacksSql.markPurged(context.sql);
    return "done";
  }
  PacksSql.markOwnPurged(context.sql);
  return 0;
}

/**
 * A networked purge's second part: the keys it borrowed, one owner's ≤ 1,000 a step, released to
 * the ledger (1); what that leaves no one holding (orphans their owner released first) is deleted
 * under its owner's prefix (≤1), and the keys leave the list. 2 subrequests.
 */
async function releaseBorrowedStep(
  context: Repo.Context,
  networkId: number,
  repo: string,
): Promise<number | "done"> {
  const keys = nextBorrowed(context, repo, 1000);
  if (keys.length === 0) {
    PacksSql.markPurged(context.sql);
    return "done";
  }
  const deletable = await context.ports.forks.release(
    networkId,
    context.entity.repoId,
    keys,
  );
  if (deletable.length > 0) {
    const first = deletable[0] ?? "";
    await context.ports.engine.deletePacks(
      first.slice(0, first.indexOf("/")),
      deletable,
    );
  }
  context.storage.transactionSync(() => {
    for (const key of keys) PacksSql.deletePack(context.sql, key);
    ForksSql.dropHeld(context.sql, keys);
  });
  return 0;
}

/** Whether the purge's packs are all deleted. */
const purged = (context: Repo.Context): boolean =>
  PacksSql.selectPurged(context.sql);

const packsPolicies: Queue.Policies<PacksMessage> = {
  "packs/receive-expire": {
    kind: "must-not-be-lost",
    why: "A push never committed holds its reservation against the payer's limit, and its stored pack is reachable by nothing, until this runs. Scheduled at the receive's expiry.",
    cost: 0,
  },
  "packs/settle": {
    kind: "must-not-be-lost",
    why: "A push's usage, decided in its commit's transaction, or a create's slot, in its construction's: lost, the payer's count is wrong forever. Queued so neither makes the call, and retried by itself.",
    cost: 1,
    rows: { read: 20, written: 4 },
  },
  "packs/repack": {
    kind: "may-be-dropped",
    why: "A merge repackPlan says is due, marked by a pack insert: ordered against the swap that lists its output. Lost, the next insert marks it again, and only streaming efficiency waits. Its one call starts the Container job.",
    cost: 1,
    rows: { read: 40, written: 16 },
  },
  "packs/reclaim": {
    kind: "must-not-be-lost",
    why: "Reclaim's next step (a scan, or a rewrite of the pack it picked): how a pushed-away object leaves storage. Lost, its mark stays set and nothing sends it again until the next deletion or forced update. Two calls: the job's roots stored (EngineService put), then the Container job started; a failed start is recorded and retried by itself, never thrown.",
    cost: 2,
    rows: { read: 100, written: 27 },
  },
  "packs/revive": {
    kind: "must-not-be-lost",
    why: "A pack an administrator is putting back (the update's guard) is listed only once the engine says it lifted the pack's tombstone: lost, it's never listed, and clean-up stays stopped. One call (EngineDomain /revive); an engine that lifts none, or fails, is asked again later, doubling from a minute up to an hour, never thrown.",
    cost: 1,
    rows: { read: 40, written: 12 },
  },
  "packs/index": {
    kind: "may-be-dropped",
    why: "A code index build, marked by a push to HEAD's branch or a query that found the index behind: ordered against the pack jobs, one at a time. Lost, its mark stays set and the next job's end, push or query sends it again; only the index's freshness waits. Its one call starts the Container job; a failed start is recorded and marked again, never thrown.",
    cost: 1,
    rows: { read: 50, written: 17 },
  },
  "packs/mirror": {
    kind: "may-be-dropped",
    why: "The mirror's push, wanted when its default branch or a v* tag moves, when it's set up, or when an admin asks: ordered against the pack jobs, one at a time. Lost, its want stays on the mirror's row and the next pack job's end, push or ask sends it again; only the mirror's freshness waits. Two calls: the key as given to the mirror, and the Container job's start; a failed start is recorded and tried again later, never thrown.",
    cost: 2,
  },
  "packs/cover": {
    kind: "must-not-be-lost",
    why: "A clone's cover, which full clones wait for: lost, its row stays running until its deadline's packs/cover-swap fails it, and clones asking meanwhile wait on it. Two calls: the roots object's put, then the Container job's start; a failed start ends the cover failed, never thrown.",
    cost: 2,
  },
  "packs/cover-swap": {
    kind: "must-not-be-lost",
    why: "A cover's report made the ready cover, or its deadline: lost, the cover stays building and clones wait on it until the next ask finds it past its deadline. No call: one transaction.",
    cost: 0,
  },
  "packs/cover-reach": {
    kind: "must-not-be-lost",
    why: "A suspended rest's reach check, after a clone ref moved away from a tip it holds: lost, the rest stays suspended, never served, and full clones wait on it and then have the engine build theirs. At most MAX_REACH (8) engine reach calls, one per tip that moved away; an error drops the rest, never thrown.",
    cost: 8,
  },
  "packs/check": {
    kind: "must-not-be-lost",
    why: "An administrator's connectivity check, recorded as the running pack job: lost, its job holds the repository's one job slot until its deadline swap refuses it. Two calls: the roots object's put, then the Container job's start; a failed start ends the job refused, never thrown.",
    cost: 2,
  },
  "packs/removal": {
    kind: "must-not-be-lost",
    why: "A removal's look, which an administrator waits for: lost, the removal stays looking and no other can be asked. Two calls: the roots object's put, then the Container job's start; a failed start ends the removal failed, never thrown. Sent again when a pack job it waited for ends.",
    cost: 2,
  },
  "packs/commits": {
    kind: "may-be-dropped",
    why: "A step of commit search's walk, marked by a push to HEAD's branch, by the step before, or by a query that found the index behind. Lost, its mark stays set, and the next push, or a query once it's overdue, sends it again; only the index's freshness waits. Its one call is the engine's log page; a failure is logged and put off (1 h, 6 h, then 24 h in a row), never thrown.",
    cost: 1,
    // A fixed part and a part per commit the step adds, up to a page (commits-ops.ts WALK_ROWS).
    rows: CommitsOps.WALK_ROWS,
  },
  "packs/collect": {
    kind: "must-not-be-lost",
    why: "Garbage packs leave R2 only through it: lost, its mark stays set and nothing arms another, so a pushed-away object reclaim rewrote out stays stored. One page per step, at most 1,000 keys, one EngineService delete (and the ledger's release first in a fork network); a failure retries itself with backoff, never thrown.",
    cost: 2,
  },
  "packs/orphans": {
    kind: "must-not-be-lost",
    why: "A page of the orphan sweep: packs a job stored and never listed (a rewrite's extras whose report never came) leave R2 only through it. Lost, its mark stays set and nothing arms another. One page per step, at most 1,000 keys, one EngineService list; a failed list retries itself, never thrown.",
    cost: 1,
  },
  "packs/swap": {
    kind: "must-not-be-lost",
    why: "A job's end, on its report or at its deadline: only it lists the output or makes it garbage, and frees the repository for its next job. One transaction, no call; every failure is recorded as a refusal.",
    cost: 0,
    rows: { read: 170, written: 36 },
  },
};

export type {
  PacksMessage as Message,
  PacksReceiveExpireMessage as ReceiveExpireMessage,
  PacksSettleMessage as SettleMessage,
};
export {
  enqueueSettle,
  enqueueSettleOf,
  expireReceive,
  isPacksMessage,
  packsPolicies as policies,
  PURGE_GRACE_MS,
  purged,
  purgeStep,
  receivePacksMessage as receive,
};
