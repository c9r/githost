// A base's adoption of a deleted private head's pulls (rev-git F2; main's forks/adopt.ts): for each
// unmerged pull whose head repository was deleted, the engine stores here only what the pull's
// head reaches beyond the base, so the pull keeps its head past the head's purge and the base's
// readers see none of the head's other objects. The head's packs are held in the ledger for this
// repository meanwhile (its first step borrows them), never listed here; once
// every pull is adopted, they're released, and what no one else holds is deleted.
//
// One pull a step, by number (forks/adopt): the payer's reserve 1, the engine's adopt 1. The first
// step: the ledger's borrow 1. The last, for each owner of the packs: the ledger's release 1, its
// borrow of any needed again ≤1, the engine's delete ≤1.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as PacksSql from "../packs/packs-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as ForksCopy from "./forks-copy.ts";
import * as ForksSql from "./forks-sql.ts";

/** The next pull after `after` whose deleted head `head` (its packs `keys`) this base adopts. */
interface ForksAdoptMessage {
  readonly type: "forks/adopt";
  readonly head: number;
  readonly keys: readonly string[];
  readonly after: number;
  /** A pull before `after` couldn't be adopted, so the head's packs stay held for it. */
  readonly unadopted?: true | undefined;
  /** The ledger has this repository's borrow of `keys`: the first step's work. */
  readonly borrowed?: true | undefined;
}

/** Queue the adoption of `head`'s pulls here, from its first (in the caller's transaction). */
function enqueueAdopt(
  sql: SqlStorage,
  head: number,
  keys: readonly string[],
): void {
  ForksSql.hold(sql, head, keys);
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
  if (m.after === 0 && m.borrowed !== true) return borrowHead(context, m);
  const number = PullsSql.selectGoneHeadedIn(sql, m.head, m.after);
  if (number === undefined) return releaseHead(context, m);
  const pull = PullsSql.selectRow(sql, number);
  if (pull === undefined) return next(context, m, number);
  // Stored already, while the fork was there (forks-copy.ts).
  if (ForksSql.holdsHead(sql, number, pull.headOid)) {
    context.storage.transactionSync(() => {
      PullsSql.markHeadKept(sql, number, now);
      enqueueNext(sql, m, number);
    });
    return;
  }
  await ForksCopy.storeHead(
    context,
    { source: m.head, keys: m.keys, pull },
    (stored) => {
      // A removal let go of its commits meanwhile: nothing of it is kept.
      if (stored === "let-go") {
        enqueueNext(sql, m, number);
        return;
      }
      // Nothing found, or too much, leaves the pull on the head's packs alone.
      if (typeof stored === "string") {
        console.error(
          `forks/adopt: r${String(context.entity.repoId)} pull ${String(number)}: its head ${pull.headOid} ${stored === "too-large" ? "is too large to adopt" : `is in none of the packs of r${String(m.head)}`}; they're kept`,
        );
        enqueueNext(sql, { ...m, unadopted: true }, number);
        return;
      }
      // Stored here, or here already: its ref is advertised again.
      ForksSql.setHeld(sql, number, pull.headOid, stored);
      PullsSql.markHeadKept(sql, number, now);
      enqueueNext(sql, m, number);
    },
  );
}

/** The first step: this repository borrows the head's packs, long before the head's own purge. */
async function borrowHead(
  context: Repo.Context,
  m: ForksAdoptMessage,
): Promise<void> {
  const networkId = ForksSql.selectNetwork(context.sql);
  if (networkId !== undefined)
    await context.ports.forks.borrow(networkId, context.entity.repoId, m.keys);
  next(context, { ...m, borrowed: true }, 0);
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

/**
 * Every pull seen to: the head's packs go back to the ledger, and what no one holds is deleted. Not
 * those listed here (borrowed for this repository's own history: a fork of a fork and its base list
 * the same ancestors' packs) or held for another deleted head: the ledger has one borrow for them
 * all. One owner's a step, as a purge releases what it borrowed: a delete's grant names one.
 */
async function releaseHead(
  context: Repo.Context,
  m: ForksAdoptMessage,
): Promise<void> {
  // A pull's head may be in them alone, and a release can't be undone: they stay held (fork_held)
  // until this repository's own purge.
  if (m.unadopted === true) return;
  const { sql } = context;
  const networkId = ForksSql.selectNetwork(sql);
  const [first] = m.keys;
  if (networkId === undefined || first === undefined) return;
  const owner = first.slice(0, first.indexOf("/"));
  const owned = m.keys.filter((k) => k.startsWith(owner + "/"));
  const rest = m.keys.filter((k) => !k.startsWith(owner + "/"));
  const { repoId } = context.entity;
  const listed = (): Set<string> =>
    new Set(PacksSql.select(sql).map((p) => p.key));
  // Read now, not when the adoption was queued: this repository may have come to list one since.
  const before = listed();
  const unheld = context.storage
    .transactionSync(() => ForksSql.letGo(sql, m.head, owned))
    .filter((k) => !before.has(k));
  if (unheld.length > 0) {
    const freed = await context.ports.forks.release(networkId, repoId, unheld);
    // And again: a merge-upstream may have borrowed one while the ledger answered.
    const now = listed();
    const needed = unheld.filter((k) => now.has(k) || ForksSql.isHeld(sql, k));
    if (needed.length > 0)
      await context.ports.forks.borrow(networkId, repoId, needed);
    const gone = freed.filter((k) => !needed.includes(k));
    if (gone.length > 0) await context.ports.engine.deletePacks(owner, gone);
  }
  if (rest.length > 0) next(context, { ...m, keys: rest }, m.after);
}

export type { ForksAdoptMessage as AdoptMessage };
export { adoptStep, enqueueAdopt };
