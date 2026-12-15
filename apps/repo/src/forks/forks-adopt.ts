// A base's adoption of a deleted private head's pulls (rev-git F2; main's forks/adopt.ts): for each
// unmerged pull whose head repository was deleted, the engine stores here only what the pull's
// head reaches beyond the base, so the pull keeps its head past the head's purge and the base's
// readers see none of the head's other objects. The head's packs are held in the ledger for this
// repository meanwhile (the head's forks/head-gone step borrows them), never listed here; once
// every pull is adopted, they're released, and what no one else holds is deleted.
//
// One pull a step, by number (forks/adopt): the payer's reserve 1, the engine's adopt 1. The last
// step: the ledger's release 1, the engine's delete ≤1.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { grantWith } from "../code/code-ops.ts";
import { storageKey } from "../git/git-fetch.ts";
import * as JobsOps from "../packs/jobs-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as ForksSql from "./forks-sql.ts";
import * as ForksUpstream from "./forks-upstream.ts";

/** The next pull after `after` whose deleted head `head` (its packs `keys`) this base adopts. */
interface ForksAdoptMessage {
  readonly type: "forks/adopt";
  readonly head: number;
  readonly keys: readonly string[];
  readonly after: number;
}

/** Queue the adoption of `head`'s pulls here, from its first (in the caller's transaction). */
function enqueueAdopt(
  sql: SqlStorage,
  head: number,
  keys: readonly string[],
): void {
  QueueSql.enqueue<ForksAdoptMessage>(
    sql,
    { type: "forks/adopt", head, keys, after: 0 },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * forks/adopt: the next unmerged pull from `m.head` adopts its head, and the step after it is
 * queued; none left, the head's packs are released. A failed call throws, and the queue retries the
 * step: an adopt that stored its pack and then failed to record it leaves garbage, never a pack
 * listed twice.
 */
async function adoptStep(
  context: Repo.Context,
  m: ForksAdoptMessage,
  now: number,
): Promise<void> {
  const { sql } = context;
  const number = PullsSql.selectGoneHeadedIn(sql, m.head, m.after);
  if (number === undefined) return releaseHead(context, m);
  const pull = PullsSql.selectRow(sql, number);
  if (pull === undefined) return next(context, m, number);
  // What the base holds bounds the walk; a tip the head lacks only makes the pack larger.
  const tip = RefsSql.select(
    sql,
    "refs/heads/" + context.entity.defaultBranch,
  )?.oid;
  const have = [
    ...new Set([pull.baseOid, ...(tip === undefined ? [] : [tip])]),
  ];
  const receive = await ForksUpstream.hold(context);
  // What the engine counts its pack against: the grant names these, read in the same turn.
  const against = PacksSql.select(sql).map((p) => p.key);
  const adopted = await context.ports.engine.adopt({
    ...(await grantWith(context, null, "push", m.keys)),
    source: storageKey(m.head),
    from: [...m.keys],
    head: [pull.headOid],
    have,
    ancestor: null,
    key: receive.key,
    objects: 0,
    bytes: 0,
  });
  context.storage.transactionSync(() => {
    const held = PacksSql.takeReceive(sql, receive.id);
    if (held === undefined)
      throw new Error("forks/adopt: the receive expired; the step retries");
    if (adopted.objects === 0) {
      PacksSql.insertGarbage(sql, held.packKey, "nothing to adopt", now);
      PacksActor.enqueueSettle(context, held, 0);
    } else {
      PacksSql.insert(
        sql,
        {
          key: held.packKey,
          objects: adopted.objects,
          bytes: adopted.bytes,
          agent: "fork",
          cut: null,
          merged: null,
        },
        { kind: "counted", duplicates: adopted.duplicates, against },
        now,
      );
      JobsOps.noteInsert(sql, now);
      PacksActor.enqueueSettle(context, held, adopted.bytes);
    }
    enqueueNext(sql, m, number);
  });
}

function next(
  context: Repo.Context,
  m: ForksAdoptMessage,
  after: number,
): void {
  context.storage.transactionSync(() => enqueueNext(context.sql, m, after));
}

function enqueueNext(
  sql: SqlStorage,
  m: ForksAdoptMessage,
  after: number,
): void {
  QueueSql.enqueue<ForksAdoptMessage>(
    sql,
    { ...m, after },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** Every pull adopted: the head's packs go back to the ledger, and what no one holds is deleted. */
async function releaseHead(
  context: Repo.Context,
  m: ForksAdoptMessage,
): Promise<void> {
  const networkId = ForksSql.selectNetwork(context.sql);
  if (networkId === undefined || m.keys.length === 0) return;
  const freed = await context.ports.forks.release(
    networkId,
    context.entity.repoId,
    m.keys,
  );
  if (freed.length > 0)
    await context.ports.engine.deletePacks(storageKey(m.head), freed);
}

export type { ForksAdoptMessage as AdoptMessage };
export { adoptStep, enqueueAdopt };
