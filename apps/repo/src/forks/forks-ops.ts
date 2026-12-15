// The forks aspect's operations (forks.md, "Creation", "Refs at creation", "Listing").
//
// A fork is made in RepoService's `POST /forks` (forks-service.ts): the parent's snapshot (this
// module's snapshot, in the parent), the ledger's borrow, then construction with initFork (in the
// fork). Refs past the snapshot's first page come by `forks/copy-refs`, one page a step; a step
// that meets a pack the fork doesn't list yet borrows it first, so every ref it writes has its
// objects. No R2 object is copied.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { CodeActions } from "@githost/engine/contract";
import { codeGrant } from "../code/code-ops.ts";
import * as RecordEvent from "../events/record.ts";
import * as RefsOps from "../refs/refs-ops.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import { MAX_TRACKING } from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Refs from "../refs/refs.ts";
import { ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { allows, can, subjectOf } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as Forks from "./forks.ts";
import * as ForksSql from "./forks-sql.ts";

const HEADS = "refs/heads/";
const TAGS = "refs/tags/";

/** Who can read a repository of each visibility, as an order: a loan never goes up it. */
const REACH: Readonly<Record<Repo.Visibility, number>> = {
  private: 0,
  internal: 1,
  public: 2,
};

const invalid = (field: string, message: string): never => {
  throw new HttpError({
    status: 422,
    type: "validation",
    message: field + ": " + message,
  });
};

/** A page of heads and tags after `after`: ≤ MAX_REFS_PAGE names looked at, and the last of them. */
function refsAfter(sql: SqlStorage, after: string): Forks.RefsPage {
  const rows = RefsSql.selectMany(sql, {
    prefix: "refs/",
    after,
    limit: Forks.MAX_REFS_PAGE,
  });
  const refs = rows.filter(
    (r) => r.name.startsWith(HEADS) || r.name.startsWith(TAGS),
  );
  const last = rows.at(-1)?.name;
  return {
    refs: refs.map((r) => ({ name: r.name, oid: r.oid, peeled: r.peeled })),
    after:
      rows.length === Forks.MAX_REFS_PAGE && last !== undefined ? last : null,
    packs: lent(sql),
  };
}

/** The live packs a fork borrows: 409 past MAX_LENT_PACKS (a repack brings it down). */
function lent(sql: SqlStorage): Forks.Pack[] {
  const packs = PacksSql.select(sql);
  if (packs.length > Forks.MAX_LENT_PACKS)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message:
        "the repository has too many packs to fork until its next repack: try again shortly",
      retryAfter: 60,
    });
  return packs.map((p) => ({
    key: p.key,
    objects: p.objects,
    bytes: p.bytes,
    duplicates: p.duplicates,
  }));
}

/**
 * POST /forks/snapshot, in the parent: the caller may read it; a private parent's fork isn't
 * public. One transaction joins a network (this repository's own id names it, the first time),
 * records the fork and its event, and reads the first refs page (or the default branch alone) and
 * the live packs. ≤ 1 subrequest: can().
 */
async function snapshot(
  access: Repo.ContextAccess,
  req: Forks.SnapshotRequest,
  now: number,
): Promise<Forks.Snapshot> {
  await can(access, "contents:read");
  const { context } = access;
  if (req.fork.repoId === context.entity.repoId)
    return invalid("parent", "a repository can't fork itself");
  const subject = subjectOf(access);
  return context.storage.transactionSync(() => {
    const entity = context.entity;
    const networkId = ForksSql.setNetwork(context.sql, entity.repoId);
    ForksSql.insertFork(context.sql, {
      repoId: req.fork.repoId,
      ownerId: req.fork.ownerId,
      name: req.fork.name,
      visibility: entity.visibility,
      createdAt: now,
    });
    RecordEvent.event(
      context,
      {
        type: "repo.forked",
        actor:
          subject.accountId === null
            ? null
            : { accountId: subject.accountId, ownerId: subject.ownerId },
        subject: { kind: "repo", id: String(entity.repoId) },
        payload: {
          forkId: req.fork.repoId,
          ownerId: req.fork.ownerId,
          name: req.fork.name,
        },
      },
      now,
    );
    const page: Forks.RefsPage = req.defaultBranchOnly
      ? defaultOnly(context.sql, entity.defaultBranch)
      : withDefault(
          refsAfter(context.sql, ""),
          defaultOnly(context.sql, entity.defaultBranch),
        );
    return {
      ...page,
      networkId,
      parentId: entity.repoId,
      defaultBranch: entity.defaultBranch,
      description: entity.description,
      visibility: entity.visibility,
    };
  });
}

function defaultOnly(sql: SqlStorage, branch: string): Forks.RefsPage {
  const ref = RefsSql.select(sql, HEADS + branch);
  return {
    refs:
      ref === undefined
        ? []
        : [{ name: ref.name, oid: ref.oid, peeled: ref.peeled }],
    after: null,
    packs: lent(sql),
  };
}

/** The first page with the default branch in it, wherever it sorts: a fork has it from the start. */
function withDefault(
  page: Forks.RefsPage,
  branch: Forks.RefsPage,
): Forks.RefsPage {
  const missing = branch.refs.filter(
    (b) => !page.refs.some((r) => r.name === b.name),
  );
  return missing.length === 0
    ? page
    : { ...page, refs: [...missing, ...page.refs] };
}

/** GET /forks/refs, in the parent, for one of its forks' copy steps: 404 for a repository it never forked. */
function refsPage(
  context: Repo.Context,
  forkId: number,
  after: string,
): Forks.RefsPage {
  if (!ForksSql.hasFork(context.sql, forkId))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "not a fork of this repository",
    });
  return refsAfter(context.sql, after);
}

/**
 * POST /forks/lend, in a pull's head: its live keys for base `base`, which says it's in network
 * `networkId`. The call is repo's own (S(repo, "fork")), so the claim is taken; the check is that
 * this repository is in the same network. 403 otherwise.
 */
function lend(context: Repo.Context, loan: Forks.Loan): Forks.Lent {
  const { base, networkId, track, ref } = loan;
  if (
    base === context.entity.repoId ||
    ForksSql.selectNetwork(context.sql) !== networkId
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "not in that fork network",
    });
  // A loan never shows objects to more readers than their own repository does: a fork keeps its
  // parent's visibility, but a parent's can change after (forks.md, "Visibility").
  const own = context.entity.visibility;
  if (REACH[loan.visibility] > REACH[own])
    return invalid(
      "visibility",
      `this ${own} repository's objects can't be lent to a ${loan.visibility} one`,
    );
  // A pull opening from `track`: this repository's pushes to it tell the base (synchronize).
  if (track !== null)
    context.storage.transactionSync(() =>
      ForksSql.trackOutgoing(context.sql, track, base),
    );
  const packs = lent(context.sql);
  const keys = packs.map((p) => p.key);
  if (ref === null) return { keys };
  return {
    keys,
    tip: RefsSql.select(context.sql, HEADS + ref)?.oid ?? null,
    packs,
  };
}

/**
 * POST /forks/merge-upstream, in a fork: bring `branch` up to its parent's (GitHub's sync fork). The
 * caller may write the branch (can(), 1). The parent lends its keys and the branch's tip (1); keys
 * this fork doesn't list yet are borrowed through the ledger (1) and listed for good, since the
 * branch will reference their objects. The engine says how the tips relate (mergeability, 1). A
 * branch that already has the parent's moves nothing; one behind it fast-forwards, recorded as a
 * merge by the caller. One that diverged is a 409: a merge commit here isn't built yet.
 */
async function mergeUpstream(
  access: Repo.ContextAccess,
  branch: string,
  now: number,
): Promise<Forks.MergedUpstream> {
  const ref = HEADS + branch;
  const answer = await can(access, "contents:write", { ref });
  const { context } = access;
  const parentId = context.entity.parentId;
  const networkId = ForksSql.selectNetwork(context.sql);
  if (parentId === null || networkId === undefined)
    return invalid("repository", "this repository isn't a fork");
  const ours = RefsSql.select(context.sql, ref)?.oid;
  if (ours === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "no branch " + branch + " here",
    });
  const upstream = await context.ports.forks.upstream(
    parentId,
    { repoId: context.entity.repoId, visibility: context.entity.visibility },
    networkId,
    branch,
  );
  if (upstream === "refused")
    return invalid("repository", "the parent isn't in this fork's network");
  const theirs = upstream.tip ?? null;
  if (theirs === null)
    return invalid("branch", "the parent has no branch " + branch);
  const done = (mergeType: Forks.MergedUpstream["mergeType"]) => ({
    mergeType,
    branch,
    parentId,
  });
  if (theirs === ours) return done("none");
  const listed = new Set(PacksSql.select(context.sql).map((p) => p.key));
  const fresh = (upstream.packs ?? []).filter((p) => !listed.has(p.key));
  if (fresh.length > 0) {
    await context.ports.forks.borrow(
      networkId,
      context.entity.repoId,
      fresh.map((p) => p.key),
    );
    context.storage.transactionSync(() => addPacks(context.sql, fresh, now));
  }
  const relation = await context.ports.engine.code<
    CodeActions["mergeability"]["answer"]
  >(await codeGrant(context, null), "mergeability", {
    ours,
    theirs,
    methods: ["merge"],
  });
  if (!relation.ok)
    throw new HttpError({
      status: relation.status === 422 ? 422 : 503,
      type: relation.status === 422 ? "validation" : "unavailable",
      message: relation.message,
    });
  const state = relation.value.merge?.state;
  if (state === "up-to-date") return done("none");
  if (state !== "fast-forward")
    throw new HttpError({
      status: 409,
      type: "conflict",
      message:
        "the branch has diverged from its parent's: merging it here isn't supported yet",
    });
  const moved = context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name: ref, old: ours, new: theirs, forced: false }],
      {
        by:
          answer.subject.accountId === null
            ? null
            : {
                accountId: answer.subject.accountId,
                ownerId: answer.subject.ownerId,
              },
        kind: answer.subject.ownerId === null ? "user" : "agent",
        reason: "merge",
        session: null,
        chain: answer.subject.chain,
        login: answer.subject.login,
      },
      now,
      true,
    ),
  );
  if (moved[0]?.ok !== true)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "the branch moved meanwhile: try again",
    });
  return done("fast-forward");
}

/**
 * The head's keys a read of pull `number` borrows, for its grant: none when its head is here, else
 * the head's loan (1 subrequest). 422 when the head isn't in this repository's network any longer.
 */
async function borrowedFor(
  context: Repo.Context,
  number: number | null,
): Promise<readonly string[]> {
  if (number === null) return [];
  const pull = PullsSql.selectRow(context.sql, number);
  if (pull === undefined || pull.headRepoId === context.entity.repoId)
    return [];
  return headKeys(context, pull.headRepoId, null);
}

/**
 * Head repository `headRepoId`'s live keys, lent to this one; 422 outside this network. `track`: the
 * branch a pull is opening from, which the head records for its pushes to tell this repository.
 */
async function headKeys(
  context: Repo.Context,
  headRepoId: number,
  track: string | null,
): Promise<readonly string[]> {
  const networkId = ForksSql.selectNetwork(context.sql);
  const keys =
    networkId === undefined
      ? "refused"
      : await context.ports.forks.lend(
          headRepoId,
          {
            repoId: context.entity.repoId,
            visibility: context.entity.visibility,
          },
          networkId,
          track,
        );
  if (keys === "refused")
    return invalid(
      "head",
      "the head repository isn't in this repository's fork network",
    );
  return keys;
}

/** Packs not listed yet: the fork's borrowed rows (no cut; a repack plans only its own). */
function addPacks(
  sql: SqlStorage,
  packs: readonly Forks.Pack[],
  now: number,
): void {
  const listed = new Set(PacksSql.select(sql).map((p) => p.key));
  for (const p of packs) {
    if (listed.has(p.key)) continue;
    PacksSql.insert(
      sql,
      { ...p, agent: "fork", cut: null, merged: null },
      null,
      now,
    );
  }
}

/** Write the copied refs: each a create, so a ref the fork has already (pushed since) is left as it is. */
function writeRefs(
  sql: SqlStorage,
  refs: readonly Forks.Ref[],
  write: Refs.Write,
  now: number,
): void {
  if (refs.length === 0) return;
  RefsSql.apply(
    sql,
    refs.map((r) => ({
      name: r.name,
      old: ZERO_OID,
      new: r.oid,
      peeled: r.peeled,
      forced: false,
    })),
    write,
    now,
    false,
  );
}

/** The fork's refs as written by whoever forked: recorded on each ref_log row. */
const forkWrite = (act: Acts.Def): Refs.Write => ({
  act,
  reason: "fork",
  session: null,
  chain: [],
});

/**
 * Construction's part for a fork, inside its transaction: the network, the borrowed packs, the first
 * page of refs, and the copy of the rest queued.
 */
function initFork(
  sql: SqlStorage,
  init: Forks.Init,
  act: Acts.Def,
  now: number,
): void {
  ForksSql.setNetwork(sql, init.networkId);
  addPacks(sql, init.packs, now);
  writeRefs(sql, init.refs, forkWrite(act), now);
  if (init.after !== null) enqueueCopy(sql, init.after, ActsSql.put(sql, act));
}

interface ForksCopyRefsMessage {
  readonly type: "forks/copy-refs";
  readonly after: string;
  /** Whoever forked (acts). */
  readonly act: Acts.Id;
}

function enqueueCopy(sql: SqlStorage, after: string, act: Acts.Id): void {
  const message: ForksCopyRefsMessage = { type: "forks/copy-refs", after, act };
  QueueSql.enqueue(sql, message, { priority: Queue.PRIORITY_BACKGROUND });
}

/**
 * forks/copy-refs: one page from the parent (1 subrequest); the ledger's borrow of packs the fork
 * doesn't list yet, when there are any (1). Then one transaction lists them and writes the page,
 * and queues the next. A parent gone (deleted, or it forgot the fork) ends the copy.
 */
async function copyRefsStep(
  context: Repo.Context,
  message: ForksCopyRefsMessage,
  now: number,
): Promise<void> {
  const parentId = context.entity.parentId;
  const networkId = ForksSql.selectNetwork(context.sql);
  if (parentId === null || networkId === undefined) return;
  const page = await context.ports.forks.refsPage(
    parentId,
    context.entity.repoId,
    message.after,
  );
  if (page === "gone") return;
  const listed = new Set(PacksSql.select(context.sql).map((p) => p.key));
  const fresh = page.packs.filter((p) => !listed.has(p.key));
  if (fresh.length > 0)
    await context.ports.forks.borrow(
      networkId,
      context.entity.repoId,
      fresh.map((p) => p.key),
    );
  context.storage.transactionSync(() => {
    addPacks(context.sql, page.packs, now);
    writeRefs(
      context.sql,
      page.refs,
      forkWrite(ActsSql.select(context.sql, message.act)),
      now,
    );
    if (page.after !== null) enqueueCopy(context.sql, page.after, message.act);
  });
}

/** GET /forks: the direct forks the caller may see, newest first (allows(): 0 or 1 subrequest). */
async function listForks(
  access: Repo.ContextAccess,
  cursor: string | null,
  perPage: number,
): Promise<Forks.List> {
  await allows(access, "contents:read");
  let before: ForksSql.Cursor | null = null;
  if (cursor !== null) {
    const parsed = ForksSql.parseCursor(cursor);
    if (parsed === undefined)
      throw new HttpError({
        status: 400,
        type: "contract",
        message: "cursor isn't one this list gave",
      });
    before = parsed;
  }
  return ForksSql.selectForks(
    access.context.sql,
    subjectOf(access).accountId,
    before,
    Math.min(Math.max(perPage, 1), Forks.MAX_FORKS_PAGE),
  );
}

/** How many bases one synchronize step tells (forks.md): the rest go to the next step. */
const SYNC_STEP = 3;

interface ForksSyncOutgoingMessage {
  readonly type: "forks/sync-outgoing";
  readonly ref: string;
  readonly before: Repo.Oid;
  readonly after: Repo.Oid;
  readonly forced: boolean;
  readonly by: Repo.Actor | null;
  /** The last base told: the step resumes after it. */
  readonly cursor: number;
}

/**
 * A ref write moved branch `ref` here (RefsOps.apply, in its transaction): when bases have pulls
 * from it, one forks/sync-outgoing tells them. Synchronous, no subrequest. A deleted branch moves no
 * pull's head, as for a branch in the base itself.
 */
function headPushed(
  sql: SqlStorage,
  ref: string,
  push: {
    readonly before: Repo.Oid;
    readonly after: Repo.Oid;
    readonly forced: boolean;
  },
  by: Repo.Actor | null,
): void {
  if (push.after === ZERO_OID || !ForksSql.hasOutgoing(sql, ref)) return;
  const message: ForksSyncOutgoingMessage = {
    type: "forks/sync-outgoing",
    ref,
    ...push,
    by,
    cursor: 0,
  };
  QueueSql.enqueue(sql, message, { priority: Queue.PRIORITY_BACKGROUND });
}

/**
 * forks/sync-outgoing: tell ≤ SYNC_STEP bases that `ref` moved (one call each), and queue the rest.
 * A base that answers no open pull (or is gone) is forgotten. A failed call throws, and the queue
 * retries the step: a base told twice finds its pulls already at the head and moves nothing.
 */
async function syncOutgoingStep(
  context: Repo.Context,
  message: ForksSyncOutgoingMessage,
): Promise<void> {
  const bases = ForksSql.selectOutgoing(
    context.sql,
    message.ref,
    message.cursor,
    SYNC_STEP + 1,
  );
  const now = bases.slice(0, SYNC_STEP);
  const done: number[] = [];
  const act = ActsSql.tell(
    context.sql,
    ActsSql.select(context.sql, message.act),
  );
  for (const base of now) {
    const answer = await context.ports.forks.synchronized(base, {
      head: context.entity.repoId,
      ref: message.ref,
      before: message.before,
      after: message.after,
      forced: message.forced,
      by: message.by,
    });
    if (answer === "gone" || answer.open === 0) done.push(base);
  }
  context.storage.transactionSync(() => {
    for (const base of done)
      ForksSql.dropOutgoing(context.sql, message.ref, base);
    const last = now.at(-1);
    if (bases.length > SYNC_STEP && last !== undefined)
      QueueSql.enqueue(
        context.sql,
        { ...message, cursor: last },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

/**
 * POST /forks/synchronized, in a base: head repository `body.head`'s branch moved. Each open pull
 * it heads here follows it (MergeQueueOps.pushedHead, as a push here does), as whoever pushed.
 * No subrequest; the outdate and the compute are queued.
 */
function synchronized(
  access: Repo.ContextAccess,
  body: Forks.Synchronized,
  now: number,
): Forks.SynchronizedAnswer {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const open = PullsSql.selectOpenPullsWithHead(
      context.sql,
      body.head,
      body.ref,
      MAX_TRACKING,
    ).length;
    const { act, ...push } = body;
    if (open > 0)
      MergeQueueOps.pushedHead(
        access,
        MergeQueuePath.domainPath,
        body.by === null
          ? null
          : { actor: body.by, role: null, relation: "contributor", chain: [] },
        {
          branch: body.ref,
          before: body.before,
          after: body.after,
          forced: body.forced,
        },
        now,
        body.head,
      );
    return { open };
  });
}

export type {
  ForksCopyRefsMessage as CopyRefsMessage,
  ForksSyncOutgoingMessage as SyncOutgoingMessage,
};
export {
  mergeUpstream,
  borrowedFor,
  copyRefsStep,
  headPushed,
  synchronized,
  syncOutgoingStep,
  headKeys,
  initFork,
  lend,
  listForks,
  refsPage,
  snapshot,
};
