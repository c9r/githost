// A base's adoption of a deleted fork's pulls (rev-git F2), public or private: for each pull whose head
// repository was deleted, the engine stores here only what the pull's head reaches beyond the base, so
// the pull keeps its head past the fork's purge and the base's readers see none of the fork's other
// objects. It stores no more than a copy of the head would while the fork is there (ForksCopy.roomOf):
// deleting a fork is no way past those limits. A head past them is gone with its fork, and the pull
// says so (Pulls.headMissing). The fork's packs are held in the ledger for this repository meanwhile
// (its first step borrows them), never listed here; once every pull is seen to, they're released, and
// what no one else holds is deleted.
//
// A fork restored meanwhile clears its pulls' marks (ForksOps.headGone), so the next step finds no
// pull and releases the packs; a pull's head stored by a step already running is kept as its copy.
//
// One pull a step, by number (forks/adopt): the payer's reserve 1, the engine's adopt 1. The first
// step: the ledger's borrow 1. The last, for each owner of the packs: the ledger's release 1, its
// borrow of any needed again ≤1, the engine's delete ≤1.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as PacksSql from "../packs/packs-sql.ts";
import type * as Pulls from "../pulls/pulls.ts";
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
  /** The ledger has this repository's borrow of `keys`: the first step's work. */
  readonly borrowed?: true | undefined;
  /** When it was queued: a full plan is tried again until the fork's window ends. Absent in a message queued before it was kept. */
  readonly at?: Repo.Millis | undefined;
  /** The owner's plan had no room for a pull before `after`: those are tried again in another pass. */
  readonly full?: true | undefined;
  /** A pass over the pulls the plan had no room for: the others were seen to. */
  readonly again?: true | undefined;
}

/** How long until the heads the owner's plan had no room for are tried again. */
const FULL_RETRY_MS = 24 * 60 * 60 * 1000;

/** Queue the adoption of `head`'s pulls here, from its first (in the caller's transaction). */
function enqueueAdopt(
  sql: SqlStorage,
  head: number,
  keys: readonly string[],
  at: Repo.Millis,
): void {
  ForksSql.hold(sql, head, keys);
  QueueSql.enqueue<ForksAdoptMessage>(
    sql,
    { type: "forks/adopt", head, keys, after: 0, at },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * forks/adopt: the next unmerged pull from `m.head` adopts its head, and the step after it is
 * queued; none left, the head's packs are released. A failed call throws, and the queue retries the
 * step: an adopt that stored its pack and then failed to record it leaves garbage, never a pack
 * listed twice. A head the owner's plan has no room for holds up no other: once every pull is seen
 * to, those are tried again each day while the fork could still be restored, its packs held here,
 * since a deleted fork has no later push to ask for a copy.
 */
async function adoptStep(
  context: Repo.Context,
  m: ForksAdoptMessage,
  now: number,
): Promise<void> {
  const { sql } = context;
  if (m.after === 0 && m.borrowed !== true) return borrowHead(context, m);
  const number = PullsSql.selectGoneHeadedIn(sql, m.head, m.after);
  if (number === undefined) {
    const { full, ...rest } = m;
    const due = now + FULL_RETRY_MS;
    if (full !== true || m.at === undefined || due >= m.at + RESTORE_WINDOW_MS)
      return releaseHead(context, m);
    context.storage.transactionSync(() =>
      enqueueNext(sql, { ...rest, again: true }, 0, due),
    );
    return;
  }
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
  const { missing: why } = ForksSql.selectHeadCopy(sql, number, pull.headOid);
  if (m.again === true && why !== null && why !== "failed")
    return next(context, m, number);
  // Whether the fork is still deleted is asked again at the end: a restore may have crossed this.
  const gone = (): boolean =>
    (PullsSql.selectRow(sql, number)?.headGoneAt ?? null) !== null;
  const missing = (why: Pulls.HeadMissing): void => {
    if (!PullsSql.isLetGo(sql, number) && gone())
      ForksSql.setMissing(sql, number, pull.headOid, why);
  };
  const room = ForksCopy.roomOf(sql, number);
  try {
    await ForksCopy.storeHead(
      context,
      // With no room left the engine is still asked: a head stored here already takes none.
      {
        source: m.head,
        keys: m.keys,
        pull,
        maxBytes: Math.max(room.bytes, 1),
      },
      (stored) => {
        // A removal let go of its commits meanwhile: nothing of it is kept.
        if (typeof stored === "string" && stored !== "let-go")
          missing(stored === "too-large" ? room.full : stored);
        else if (stored !== "let-go") {
          // Stored here, or here already: its ref is advertised again.
          ForksCopy.setStored(sql, pull, stored, room);
          if (gone()) PullsSql.markHeadKept(sql, number, now);
        }
        enqueueNext(sql, m, number);
      },
    );
  } catch (error) {
    if (!(error instanceof HttpError && error.type === "over-limit"))
      throw error;
    // The owner's plan is full: as for a copy, the pull is told only that it couldn't be kept.
    context.storage.transactionSync(() => {
      missing("failed");
      enqueueNext(sql, { ...m, full: true }, number);
    });
  }
}

/** The first step: this repository borrows the head's packs, long before the head's own purge. */
async function borrowHead(
  context: Repo.Context,
  m: ForksAdoptMessage,
): Promise<void> {
  const networkId = ForksSql.selectNetwork(context.sql);
  if (networkId !== undefined && m.keys.length > 0)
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
  scheduled?: Repo.Millis,
): void {
  QueueSql.enqueue<ForksAdoptMessage>(
    sql,
    { ...m, after },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      ...(scheduled === undefined ? {} : { scheduled }),
    },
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
