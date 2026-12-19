// A fork's pull request outlives the fork (forks.md, "A fork's pull request outlives its author's
// access"): the base stores each such pull's head itself, so the pull stays readable and mergeable
// once its author can't read the fork any longer, or the fork's branch is gone.
//
// - When a pull opens from a fork, follows a push there, or is reopened, its copy is asked for
//   (askCopy, in that transaction). The fork's push never waits on it or fails by it.
// - A pull has at most one forks/copy-head queued. It copies the head as it is when it runs, so a
//   burst of pushes is one or two copies. A head that moved meanwhile is asked for again at its end.
// - The fork lends its packs under the checks a read of the pull makes (ForksOps.loanFor: the author
//   reads it now, and it's no less widely read than this repository), so no check is loosened.
// - The engine stores what the head reaches beyond what's stored here: the base's tips, and the head
//   held before, which is a root of reclaim's (PullsSql.ROOTS) until this one's pack is listed. So a
//   fast-forward stores its new commits only, and what a force push leaves is reclaim's.
// - Not every head can be copied (Pulls.HeadMissing). The pull then says so, and is read from the fork
//   as before; the next push, or a reopening, tries again.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { rank } from "../repo/actions.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import { grantWith } from "../code/code-ops.ts";
import { storageKey } from "../git/git-fetch.ts";
import * as BranchLand from "../merge/branch-land.ts";
import * as JobsOps from "../packs/jobs-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import type * as Pulls from "../pulls/pulls.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as ForksOps from "./forks-ops.ts";
import * as ForksSql from "./forks-sql.ts";

/**
 * The most bytes one pull's copies store here, in all. The base's owner pays for them, and whoever
 * can fork the repository can open a pull: so a pull costs the owner at most about what one push
 * does. A pull past it is read from its fork.
 */
const MAX_PULL_BYTES = 100 * 1024 * 1024;

/**
 * The most bytes a repository stores, in all, of pulls whose author couldn't write to it when they
 * opened them: anyone may open any number of those, and a closed pull keeps its copy, so without it a
 * stranger could fill the owner's plan and stop the owner's own pushes. Past it they're read from
 * their forks.
 */
const MAX_OUTSIDE_BYTES = 100 * 1024 * 1024;

/** A copy is tried this many times, the wait doubling from the first: about an hour in all. */
const COPY_TRIES = 8;
const COPY_RETRY_MS = 30_000;

/** Pull `number`'s head is to be stored here. `at`: the due time that names this message. */
interface ForksCopyHeadMessage {
  readonly type: "forks/copy-head";
  readonly number: number;
  readonly at: Repo.Millis;
  readonly tries: number;
}

function enqueueCopy(
  sql: SqlStorage,
  number: number,
  at: Repo.Millis,
  tries: number,
): void {
  ForksSql.setPullHeadDue(sql, number, at);
  QueueSql.enqueue<ForksCopyHeadMessage>(
    sql,
    { type: "forks/copy-head", number, at, tries },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/**
 * Pull `number` may have a head in a fork that isn't stored here: queue its copy, in the caller's
 * transaction. Nothing when the head is this repository's, is stored, or has a copy due already. One
 * waiting to be retried goes now, and its later message then finds another due time and ends.
 */
function askCopy(context: Repo.Context, number: number, now: number): void {
  const { sql } = context;
  const pull = PullsSql.selectRow(sql, number);
  if (
    pull === undefined ||
    pull.headRepoId === context.entity.repoId ||
    pull.headGoneAt !== null ||
    PullsSql.isLetGo(sql, number)
  )
    return;
  const row = ForksSql.selectPullHead(sql, number);
  if (row?.heldOid === pull.headOid) return;
  if (row !== undefined && row.due !== null && row.due <= now) return;
  enqueueCopy(sql, number, now, 0);
}

/** What a pull's copies may still store here, and what's said of a head past it. */
interface Room {
  /** The most bytes the next may take: none left at 0 or less. */
  readonly bytes: number;
  readonly full: Pulls.HeadMissing;
  /** Its author couldn't write here when they opened it: counted against MAX_OUTSIDE_BYTES. */
  readonly outside: boolean;
}

/** Pull `number`'s room here: the same whether its fork is there (forks/copy-head) or deleted (forks/adopt). */
function roomOf(sql: SqlStorage, number: number): Room {
  const author = ActsSql.select(sql, PullsSql.selectAct(sql, number));
  const outside = rank(author.role) < rank("write");
  const pull =
    MAX_PULL_BYTES - (ForksSql.selectPullHead(sql, number)?.bytes ?? 0);
  const repo = outside
    ? MAX_OUTSIDE_BYTES - ForksSql.outsideBytes(sql)
    : Infinity;
  return {
    bytes: Math.min(pull, repo),
    full: repo < pull ? "repo-limit" : "too-large",
    outside,
  };
}

/** `pull`'s head is stored here, in `bytes` more of its `room`. */
function setStored(
  sql: SqlStorage,
  pull: PullsSql.PullRow,
  bytes: number,
  room: Room,
): void {
  ForksSql.setHeld(sql, pull.number, pull.headOid, bytes);
  if (room.outside) ForksSql.addOutsideBytes(sql, bytes);
}

/** A head to store here, read from repository `source` through its packs `keys`. */
interface HeadAsk {
  readonly source: number;
  readonly keys: readonly string[];
  readonly pull: PullsSql.PullRow;
  /** The most bytes the new pack may have. */
  readonly maxBytes: number;
}

/** The bytes a head took here, or why it isn't: past `maxBytes`, in no pack given, or let go of meanwhile. */
type Stored = number | "too-large" | "gone" | "let-go";

/**
 * Store here what `ask.pull`'s head reaches beyond this repository's own, as one pack. `then` runs in
 * the transaction that lists it, with its bytes, or why nothing was stored: the pack would pass
 * `maxBytes`, no pack in `keys` has the head, or a removal let go of the pull's commits while this
 * ran, and storing them would undo it. A failed call throws, and changes nothing: a pack stored and not listed is
 * garbage once its receive expires. The payer's reserve 1, the engine's adopt 1.
 */
async function storeHead(
  context: Repo.Context,
  ask: HeadAsk,
  then: (stored: Stored) => void,
): Promise<void> {
  const { sql } = context;
  const { pull } = ask;
  const tipOf = (branch: string): Repo.Oid | undefined =>
    RefsSql.select(
      sql,
      branch.startsWith("refs/") ? branch : "refs/heads/" + branch,
    )?.oid;
  const receive = await BranchLand.hold(context);
  // What the walk stops at, each stored here: never a head only borrowed, or the pack would lack
  // objects. Read in the same turn as the grant's packs, which hold them.
  const have = [
    pull.baseOid,
    tipOf(context.entity.defaultBranch),
    tipOf(pull.baseRef),
    ForksSql.selectPullHead(sql, pull.number)?.heldOid ?? undefined,
  ].filter((oid) => oid !== undefined);
  const against = PacksSql.select(sql).map((p) => p.key);
  // What's listed here is the base's own to the engine, and bounds the walk: an ancestor's packs,
  // which the head lists too, would else be copied whole.
  const from = ask.keys.filter((k) => !against.includes(k));
  const adopted = await context.ports.engine.adopt({
    ...(await grantWith(context, null, "push", from)),
    source: storageKey(ask.source),
    from,
    head: [pull.headOid],
    have: [...new Set(have)],
    ancestor: null,
    key: receive.key,
    objects: 0,
    bytes: 0,
    maxBytes: ask.maxBytes,
  });
  const now = Date.now();
  context.storage.transactionSync(() => {
    const held = PacksSql.takeReceive(sql, receive.id);
    if (held === undefined)
      throw new Error("forks: the receive expired; the step retries");
    if (PullsSql.isLetGo(sql, pull.number)) {
      PacksSql.insertGarbage(sql, held.packKey, "its pull was let go", now);
      PacksActor.enqueueSettle(context, held, 0);
      then("let-go");
      return;
    }
    // Each of the three comes with no objects: only the last means the head is stored here.
    if (adopted.headMissing || adopted.tooLarge || adopted.objects === 0) {
      PacksSql.insertGarbage(sql, held.packKey, "nothing to adopt", now);
      PacksActor.enqueueSettle(context, held, 0);
      then(adopted.headMissing ? "gone" : adopted.tooLarge ? "too-large" : 0);
      return;
    }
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
    then(adopted.bytes);
  });
}

/**
 * forks/copy-head: store the pull's head here. The fork's loan 1, the payer's reserve 1, the engine's
 * adopt 1. Never throws: a failure is tried again COPY_TRIES times, then recorded on the pull.
 */
async function copyHeadStep(
  context: Repo.Context,
  m: ForksCopyHeadMessage,
): Promise<void> {
  const { sql } = context;
  const row = ForksSql.selectPullHead(sql, m.number);
  // Another message has the pull's copy now, or a removal let go of its commits and dropped the row.
  if (row?.due !== m.at || PullsSql.isLetGo(sql, m.number)) return;
  const pull = PullsSql.selectRow(sql, m.number);
  // The step's end, in the transaction of what it did: a head that moved meanwhile is asked for again.
  // Nothing, when a removal let go of the pull while the step waited: the row is gone, and stays so.
  const end = (): void => {
    if (PullsSql.isLetGo(sql, m.number)) return;
    ForksSql.setPullHeadDue(sql, m.number, null);
    askCopyIfMoved(context, m.number, pull?.headOid);
  };
  const missing = (why: Pulls.HeadMissing): void => {
    context.storage.transactionSync(() => {
      if (pull !== undefined)
        ForksSql.setMissing(sql, m.number, pull.headOid, why);
      end();
    });
  };
  // Its deletion's own steps keep a deleted fork's heads (forks/head-gone, forks/adopt).
  if (
    pull === undefined ||
    pull.headGoneAt !== null ||
    row.heldOid === pull.headOid
  ) {
    context.storage.transactionSync(end);
    return;
  }
  // The same branch may head a pull into another base, whose copy stored it.
  if (ForksSql.holdsAny(sql, pull.headOid)) {
    context.storage.transactionSync(() => {
      ForksSql.setHeld(sql, m.number, pull.headOid, 0);
      end();
    });
    return;
  }
  const room = roomOf(sql, m.number);
  if (room.bytes <= 0) {
    missing(room.full);
    return;
  }
  try {
    const keys = await ForksOps.loanFor(context, pull);
    if (keys === null) {
      missing("unreadable");
      return;
    }
    await storeHead(
      context,
      { source: pull.headRepoId, keys, pull, maxBytes: room.bytes },
      (stored) => {
        if (stored === "let-go") return;
        if (typeof stored === "string")
          ForksSql.setMissing(
            sql,
            m.number,
            pull.headOid,
            stored === "too-large" ? room.full : stored,
          );
        else setStored(sql, pull, stored, room);
        end();
      },
    );
  } catch (error) {
    if (error instanceof HttpError && error.type === "over-limit") {
      // The owner's plan is full: they're told so themselves (billing.md), and a pull's readers aren't.
      missing("failed");
      return;
    }
    console.error(
      `forks/copy-head: r${String(context.entity.repoId)} pull ${String(m.number)}, try ${String(m.tries + 1)}:`,
      error instanceof Error ? error.message : String(error),
    );
    if (m.tries + 1 >= COPY_TRIES) {
      missing("failed");
      return;
    }
    context.storage.transactionSync(() => {
      if (PullsSql.isLetGo(sql, m.number)) return;
      enqueueCopy(
        sql,
        m.number,
        Date.now() + COPY_RETRY_MS * 2 ** m.tries,
        m.tries + 1,
      );
    });
  }
}

/** The pull's head isn't the one a copy just ended with (`was`): a push followed meanwhile. */
function askCopyIfMoved(
  context: Repo.Context,
  number: number,
  was: Repo.Oid | undefined,
): void {
  const head = PullsSql.selectRow(context.sql, number)?.headOid;
  if (head !== undefined && head !== was) askCopy(context, number, Date.now());
}

export type { ForksCopyHeadMessage as CopyHeadMessage };
export {
  COPY_TRIES,
  MAX_OUTSIDE_BYTES,
  MAX_PULL_BYTES,
  askCopy,
  copyHeadStep,
  roomOf,
  setStored,
  storeHead,
};
