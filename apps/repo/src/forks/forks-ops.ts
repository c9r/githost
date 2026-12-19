// The forks aspect's operations (forks.md, "Creation", "Refs at creation", "Listing").
//
// A fork is made in RepoService's `POST /forks` (forks-service.ts): the parent's snapshot (this
// module's snapshot, in the parent), the ledger's borrow, then construction with initFork (in the
// fork). Refs past the snapshot's first page come by `forks/copy-refs`, one page a step; a step
// that meets a pack the fork doesn't list yet borrows it first, so every ref it writes has its
// objects. No R2 object is copied.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import { isAgentId } from "@githost/directory/read";
import type { Principal } from "@githost/lib/claims";
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as RecordEvent from "../events/record.ts";
import { storageKey } from "../git/git-fetch.ts";
import * as JobsOps from "../packs/jobs-ops.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import { MAX_TRACKING } from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Refs from "../refs/refs.ts";
import { recorded } from "../repo/acting.ts";
import { ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { allows, can, canAsCaller, canStill, subjectOf } from "../repo/can.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as Forks from "./forks.ts";
import * as ForksAdopt from "./forks-adopt.ts";
import * as ForksCopy from "./forks-copy.ts";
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
    // A hidden pack holds what the fork has no root for: lent, it's never streamed.
    stray: p.stray !== undefined || p.hidden,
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
  const answer = await can(access, "contents:read");
  // A fork is recorded here, as its maker's: not a visitor's to do.
  if (answer.visitor === true)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "this credential doesn't include the repository to fork",
    });
  const { context } = access;
  if (req.fork.repoId === context.entity.repoId)
    return invalid("parent", "a repository can't fork itself");
  const subject = subjectOf(access);
  return context.storage.transactionSync(() => {
    const entity = context.entity;
    const networkId = ForksSql.setNetwork(context.sql, entity.repoId);
    ForksSql.insertFork(
      context.sql,
      {
        repoId: req.fork.repoId,
        ownerId: req.fork.ownerId,
        name: req.fork.name,
        visibility: entity.visibility,
        createdAt: now,
      },
      subject.accountId,
    );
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
      { act: ActsSql.put(context.sql, answer.act) },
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

/**
 * GET /forks/refs, in the parent, for one of its forks' copy steps: 404 for a repository it never
 * forked; 403 when the fork (`visibility`) is more widely read than this repository is now, which
 * a parent made private mid-copy is (rev-git F3): its packs are lent to no wider audience.
 */
function refsPage(
  context: Repo.Context,
  forkId: number,
  after: string,
  visibility: Repo.Visibility,
): Forks.RefsPage {
  if (!ForksSql.hasFork(context.sql, forkId))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "not a fork of this repository",
    });
  const own = context.entity.visibility;
  if (REACH[visibility] > REACH[own])
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: `this ${own} repository's refs can't be copied to a ${visibility} fork`,
    });
  return refsAfter(context.sql, after);
}

/**
 * POST /forks/lend, in a pull's head: its live keys for base `base`, which says it's in network
 * `networkId`. The call is repo's own (S(repo, "fork")), so the claim is taken; the check is that
 * this repository is in the same network. 403 otherwise.
 */
async function lend(
  access: Repo.ContextAccess,
  loan: Forks.Loan,
): Promise<Forks.Lent> {
  const { context } = access;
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
  // Only to someone who reads it here (the Tenant's role, 1; an agent's home grant, 1): a removed
  // collaborator's fork, or a pull they opened, borrows nothing more from it. The caller, with the
  // claims it presented (its token, grant version and chain); a pull's author read later, as its
  // account stands, within what it opened the pull with.
  try {
    if (loan.caller !== null)
      await canAsCaller(access, loan.caller, "contents:read");
    else await canStill(access, loan.reader, "contents:read");
  } catch (e) {
    // An agent whose grant has expired since it opened the pull (401) is an author who can't read it, said of the pull: whoever asks isn't the one to sign in again.
    if (
      e instanceof HttpError &&
      (e.status === 403 ||
        e.status === 404 ||
        (e.status === 401 && loan.caller === null))
    )
      throw new HttpError({
        status: 403,
        type: "unreadable",
        message: "the reader can't read this repository",
      });
    throw e;
  }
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
 * The head's keys a read of pull `number` borrows, for its grant: none when all it reads (`reading`;
 * null: not known) is stored here (forks-copy.ts), else the head's loan (1 subrequest). When the
 * head no longer lends, the read goes on with what's stored here; 422 when that isn't the pull's
 * head and the read is of it.
 */
async function borrowedFor(
  context: Repo.Context,
  number: number | null,
  reading: readonly Repo.Oid[] | null = null,
): Promise<readonly string[]> {
  if (number === null) return [];
  const pull = PullsSql.selectRow(context.sql, number);
  // A deleted head lends nothing: the pull reads what this repository holds of it.
  if (
    pull === undefined ||
    pull.headRepoId === context.entity.repoId ||
    pull.headGoneAt !== null
  )
    return [];
  const { sql } = context;
  const held = ForksSql.selectPullHead(sql, number)?.heldOid ?? null;
  const stored = new Set([
    held,
    pull.baseOid,
    RefsSql.select(sql, HEADS + pull.baseRef)?.oid,
  ]);
  if (reading?.every((oid) => stored.has(oid)) === true) return [];
  const keys = await loanFor(context, pull);
  if (keys !== null) {
    // Open since before heads were stored here: its first read asks for the copy.
    if (ForksSql.selectPullHead(sql, number) === undefined)
      context.storage.transactionSync(() => {
        ForksCopy.askCopy(context, number, Date.now());
      });
    return keys;
  }
  if (
    held === pull.headOid ||
    (held !== null && reading !== null && !reading.includes(pull.headOid))
  )
    return [];
  return invalid("head", "the pull's author can't read the head repository");
}

/**
 * The live keys of the fork `pull`'s head is in, lent for the pull's author, who offered the head to
 * this repository's readers: null once they can't read the fork, or it isn't lent to this
 * repository (another network, or less widely read). 1 subrequest.
 */
async function loanFor(
  context: Repo.Context,
  pull: PullsSql.PullRow,
): Promise<readonly string[] | null> {
  const { sql } = context;
  try {
    const lent = await headKeys(
      context,
      pull.headRepoId,
      null,
      ActsSql.select(sql, PullsSql.selectAct(sql, pull.number)),
      null,
    );
    return lent.keys;
  } catch (error) {
    if (error instanceof HttpError && error.status === 422) return null;
    throw error;
  }
}

/**
 * Head repository `headRepoId`'s live keys, lent to this one for `reader` (a pull's author); 422
 * outside this network or once the reader can't read the head. `track`: the branch a pull is
 * opening from, which the head records for its pushes to tell this repository, and whose tip the
 * loan carries (`tip`, null when the head has no such branch). `caller`: the reader's own claims
 * when the reader is this request's caller (opening a pull), so the head decides as them.
 */
async function headKeys(
  context: Repo.Context,
  headRepoId: number,
  track: string | null,
  reader: Acts.Def,
  caller: Principal | null,
): Promise<Forks.Lent> {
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
          reader,
          caller,
        );
  if (keys === "unreadable")
    return invalid("head", "the pull's author can't read the head repository");
  if (keys === "refused")
    return invalid(
      "head",
      "the head repository isn't in this repository's fork network",
    );
  return keys;
}

/**
 * The lender's live packs (`packs`: all of them, as it lists them), those not listed yet: the
 * borrower's rows for them (no cut; a repack plans only its own). Each was counted against the
 * lender's, so a pack the borrower lists that the lender doesn't (its own push, or one the lender
 * has since merged into a pack listed here now) leaves the count open (insertPack).
 */
function addPacks(
  sql: SqlStorage,
  packs: readonly Forks.Pack[],
  now: number,
): void {
  const listed = new Set(PacksSql.select(sql).map((p) => p.key));
  const fresh = packs.filter((p) => !listed.has(p.key));
  const against = packs.map((p) => p.key);
  for (const { key, objects, bytes, duplicates, stray } of fresh)
    PacksSql.insert(
      sql,
      {
        key,
        objects,
        bytes,
        agent: "fork",
        cut: null,
        merged: null,
        stray: stray ? [PacksSql.UNKNOWN_TIP] : [],
      },
      { kind: "counted", duplicates, against },
      now,
    );
  if (fresh.length > 0) JobsOps.noteInsert(sql, now);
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
    context.entity.visibility,
  );
  // Gone, or made less widely read than this fork: the copy stops with what it has.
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
  skip: number,
): Promise<Forks.List> {
  const viewer = await allows(access, "contents:read");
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
    viewer.accountId,
    before,
    Math.min(Math.max(perPage, 1), Forks.MAX_FORKS_PAGE),
    skip,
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
  /** Who moved it (acts). */
  readonly act: Acts.Id;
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
  act: Acts.Def,
): void {
  if (push.after === ZERO_OID || !ForksSql.hasOutgoing(sql, ref)) return;
  const message: ForksSyncOutgoingMessage = {
    type: "forks/sync-outgoing",
    ref,
    ...push,
    act: ActsSql.put(sql, act),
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
      act,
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
 * POST /forks/synchronized, in a base: head repository `body.head`'s branch moved. When it heads
 * open pulls here, one forks/follow is queued: each follows it while its author reads the head.
 * No subrequest.
 */
function synchronized(
  access: Repo.ContextAccess,
  body: Forks.Synchronized,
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
      QueueSql.enqueue<ForksFollowMessage>(
        context.sql,
        {
          type: "forks/follow",
          ...push,
          act: ActsSql.put(context.sql, ActsSql.hear(context.sql, act)),
        },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
    return { open };
  });
}

/** A head repository's push, which this base's pulls from it follow (forks/follow). */
interface ForksFollowMessage extends Omit<Forks.Synchronized, "act"> {
  readonly type: "forks/follow";
  /** Who pushed it there (acts). */
  readonly act: Acts.Id;
}

/**
 * Whose role a head repository's pusher has here, where not its own: this repository's own Tenant
 * says (1 call), since a role in the fork is nobody's role here. Not asked for a person, or for an
 * agent a person made: each counts as itself. Without the agent's home, so nothing is asked of its
 * grant: it may have been revoked since it pushed, and its push still counts.
 */
async function pusherRoleFrom(
  context: Repo.Context,
  { accountId, chain }: Acts.Def,
): Promise<Acts.RoleFrom | null> {
  const maker = chain[0];
  if (accountId === null || maker === undefined || !isAgentId(maker))
    return null;
  const answer = await context.ports.tenant.role(context.entity.tenantId, {
    repoId: context.entity.repoId,
    accountId,
    chain,
    homeId: null,
  });
  return answer.countsAs;
}

/**
 * forks/follow, in a base: the open pulls headed at `m.ref` in `m.head` follow its push
 * (MergeQueueOps.pushedHead, as a push here does, as whoever pushed), each only while its author
 * reads the head now (the head's forks/readers, ≤ 2 calls: MAX_TRACKING authors, MAX_READERS a
 * call), as whom its Tenant says the pusher counts (≤ 1 more),
 * and only while the head's branch is still at `m.after`: a step retried after a later
 * push, or run after it, would move the pulls back to an older head (main's syncForkPulls skipped
 * a sync once the branch had moved again). The later push's own step carries them. Someone who opened a pull from a repository they could read then, and can't now, gets
 * none of its later commits (hardening M1). A failed call throws, and the queue retries the step.
 */
async function followStep(
  context: Repo.Context,
  m: ForksFollowMessage,
  now: number,
): Promise<void> {
  const numbers = PullsSql.selectOpenPullsWithHead(
    context.sql,
    m.head,
    m.ref,
    MAX_TRACKING,
  );
  const authorOf = new Map<number, Repo.AccountId>();
  const authors = new Map<Repo.AccountId, Repo.Actor>();
  for (const number of numbers) {
    const issue = IssuesSql.selectRow(context.sql, number);
    if (issue === undefined) continue;
    authorOf.set(number, issue.authorId);
    authors.set(issue.authorId, {
      accountId: issue.authorId,
      ownerId: issue.authorOwnerId,
    });
  }
  const asked = [...authors.values()];
  const reading = new Set<Repo.AccountId>();
  for (let i = 0; i < asked.length; i += Forks.MAX_READERS) {
    const answer = await context.ports.forks.readers(
      m.head,
      asked.slice(i, i + Forks.MAX_READERS),
      m.ref,
    );
    // A head deleted since: its head-gone marks the pulls.
    if (answer === "gone") return;
    // Moved again since this push: the later push's step carries the pulls.
    if (answer.tip !== m.after) return;
    for (const id of answer.readers) reading.add(id);
  }
  const follows = new Set(
    numbers.filter((n) => {
      const author = authorOf.get(n);
      return author !== undefined && reading.has(author);
    }),
  );
  if (follows.size === 0) return;
  const pushed = ActsSql.select(context.sql, m.act);
  // It held no role here to push with: the one it had was the head repository's.
  const act: Acts.Def = {
    ...pushed,
    role: null,
    roleFrom: await pusherRoleFrom(context, pushed),
  };
  const actor = Acts.actorOf(act);
  context.storage.transactionSync(() => {
    MergeQueueOps.pushedHead(
      { context, claims: undefined, iss: undefined },
      MergeQueuePath.domainPath,
      actor === null
        ? null
        : recorded({ actor, act, role: null, relation: "contributor" }),
      {
        branch: m.ref,
        before: m.before,
        after: m.after,
        forced: m.forced,
        act,
      },
      now,
      m.head,
      follows,
    );
    for (const number of follows) ForksCopy.askCopy(context, number, now);
  });
}

/**
 * POST /forks/readers, in a head: of `readers`, those who read this repository now. Everyone for
 * a public one; the owner and the owner's agents; else whoever the Tenant answers a role for (1).
 * With `branch`, its tip here now too (null when it's gone).
 */
async function readersOf(
  context: Repo.Context,
  readers: readonly Repo.Actor[],
  branch?: string,
): Promise<Forks.ReadersAnswer> {
  const repo = context.entity;
  if (repo.state !== "live")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  const tip =
    branch === undefined
      ? {}
      : {
          tip: RefsSql.select(context.sql, "refs/heads/" + branch)?.oid ?? null,
        };
  if (repo.visibility === "public")
    return { readers: readers.map((r) => r.accountId), ...tip };
  const owned = (r: Repo.Actor): boolean =>
    r.accountId === repo.ownerId || r.ownerId === repo.ownerId;
  const rest = readers.filter((r) => !owned(r)).map((r) => r.accountId);
  const roles =
    rest.length === 0
      ? []
      : (
          await context.ports.tenant.roles(repo.tenantId, {
            repos: [repo.repoId],
            accounts: rest,
          })
        ).roles;
  const roled = new Set(
    roles.filter((r) => r.repoId === repo.repoId).map((r) => r.accountId),
  );
  return {
    readers: readers
      .filter((r) => owned(r) || roled.has(r.accountId))
      .map((r) => r.accountId),
    ...tip,
  };
}

/**
 * A repository deleted or restored telling the bases its branches head pulls in, one a step: each
 * marks its pulls from here, and stores of the deleted one's packs what those pulls reach. A fork's
 * parent is told too, in the same walk and under the same seq, so its forks row and forks_count follow;
 * a parent with no pulls from here is told only that (`pulls: false`).
 */
interface ForksHeadGoneMessage {
  readonly type: "forks/head-gone";
  /** The last base done: the step resumes after it. */
  readonly cursor: number;
  /**
   * Who deleted or restored this repository: each base's head_ref_deleted or head_ref_restored names
   * them, as GitHub's does. Absent in a message queued before it was kept (read as null: nobody named).
   */
  readonly by?: Repo.Actor | null | undefined;
  /** It's back: restored. Absent: deleted. */
  readonly live?: true | undefined;
  /** The event that did it. Absent in a message queued before it was kept: older than any. */
  readonly seq?: number | undefined;
}

/** Pulls a base marks in one call: one transaction each, no subrequest. */
const HEAD_GONE_STEP = 100;

/**
 * This repository is being deleted, or restored (`live`), by event `seq` (RepoOps, in its
 * transaction): when its branches head pulls elsewhere, queue telling those bases.
 */
function tellBases(
  context: Repo.Context,
  by: Repo.Actor | null,
  seq: number,
  live: boolean,
): void {
  if (nextTold(context, 0) === undefined) return;
  QueueSql.enqueue<ForksHeadGoneMessage>(
    context.sql,
    {
      type: "forks/head-gone",
      cursor: 0,
      by,
      seq,
      ...(live ? { live } : {}),
    },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * The next repository past `cursor` (by id) to tell of this one's deletion or restoring: a base its
 * branches head pulls in, or its parent; `pulls` false for a parent that's no base. One row.
 */
function nextTold(
  context: Repo.Context,
  cursor: number,
): { readonly id: number; readonly pulls: boolean } | undefined {
  const [base] = ForksSql.selectOutgoingBases(context.sql, cursor, 1);
  const parent = context.entity.parentId;
  if (
    parent !== null &&
    parent > cursor &&
    (base === undefined || parent < base)
  )
    return { id: parent, pulls: false };
  return base === undefined ? undefined : { id: base, pulls: true };
}

/**
 * Whether this deleted repository is still telling the bases its branches head pulls in
 * (forks/head-gone, held or not): its purge keeps its packs, and its storage, until it's done or
 * dropped. A head-gone that throws holds only its own lane, so the purge looks.
 */
function telling(context: Repo.Context): boolean {
  return QueueSql.pending(context.sql, "forks/head-gone");
}

/**
 * The packs a base adopts a deleted head's pulls from: this repository's listed packs but the base's
 * own, or none past MAX_LENT_PACKS (a deleted repository never repacks; its pulls then keep only
 * what's stored in the base already, and the others say their head is gone).
 */
function keptBy(sql: SqlStorage, base: number): Forks.Pack[] {
  const packs = PacksSql.select(sql);
  if (packs.length > Forks.MAX_LENT_PACKS) return [];
  const own = storageKey(base) + "/";
  return packs
    .filter((p) => !p.key.startsWith(own))
    .map((p) => ({
      key: p.key,
      objects: p.objects,
      bytes: p.bytes,
      duplicates: p.duplicates,
      stray: p.stray !== undefined || p.hidden,
    }));
}

/**
 * One step of forks/head-gone, for one base: it marks its pulls from here, or clears their marks (1).
 * The packs are the base's to borrow (forks/adopt's first step), since it gives them back too:
 * borrowed from here, one could reach the ledger after its release and stay for good. A lost step
 * runs again whole, each part idempotent. A base with more pulls to mark is asked again. A telling
 * this repository has since undone says nothing more: the one queued after it goes to every base.
 * 1 subrequest.
 */
async function headGoneStep(
  context: Repo.Context,
  message: ForksHeadGoneMessage,
): Promise<void> {
  const live = message.live === true;
  if (live !== (context.entity.state === "live")) return;
  const told = nextTold(context, message.cursor);
  if (told === undefined) return;
  const base = told.id;
  const networkId = ForksSql.selectNetwork(context.sql);
  const answer = await context.ports.forks.headGone(base, {
    head: context.entity.repoId,
    live,
    seq: message.seq ?? 0,
    packs:
      live || networkId === undefined || !told.pulls
        ? []
        : keptBy(context.sql, base),
    by: message.by ?? null,
    ...(told.pulls ? {} : { pulls: false }),
  });
  const cursor = answer !== "gone" && answer.more ? message.cursor : base;
  const more =
    cursor === message.cursor || nextTold(context, cursor) !== undefined;
  if (more)
    context.storage.transactionSync(() =>
      QueueSql.enqueue<ForksHeadGoneMessage>(
        context.sql,
        { ...message, cursor },
        { priority: Queue.PRIORITY_BACKGROUND },
      ),
    );
}

/**
 * POST /forks/head-gone, in a base: repository `told.head` was deleted, or is `live` again, by
 * `told.by` (null: not known). Its pulls here are marked head-gone, or their marks cleared, ≤
 * HEAD_GONE_STEP a call (`more` when others remain), each event naming who did it. Once every pull of
 * a deleted one is marked, each adopts its head from `told.packs` (forks/adopt); one restored asks for
 * a copy of whatever isn't stored here. A telling older than the last heard changes nothing. No subrequest.
 */
function headGone(
  access: Repo.ContextAccess,
  told: Forks.HeadGone,
  now: number,
): Forks.HeadGoneAnswer {
  const { context } = access;
  const { sql } = context;
  const { head, live, packs, by } = told;
  if (!ForksSql.hearHead(sql, head, told.seq))
    return { marked: 0, more: false };
  // A fork of this one: its row and forks_count follow, under the same seq.
  context.storage.transactionSync(() =>
    ForksSql.markForkGone(sql, head, !live),
  );
  // Told only as its parent: none of its branches head pulls here.
  if (told.pulls === false) return { marked: 0, more: false };
  const pulls = PullsSql.selectPullsHeadedIn(
    sql,
    head,
    live,
    HEAD_GONE_STEP + 1,
  );
  const marking = pulls.slice(0, HEAD_GONE_STEP);
  for (const number of marking)
    if (live)
      context.storage.transactionSync(() => {
        PullsOps.markHeadBack(access, number, by, now);
        ForksCopy.askCopy(context, number, now);
      });
    else PullsOps.markHeadGone(access, number, by, now);
  const more = pulls.length > HEAD_GONE_STEP;
  if (!live && !more)
    context.storage.transactionSync(() =>
      ForksAdopt.enqueueAdopt(
        sql,
        head,
        packs.map((p) => p.key),
        now,
      ),
    );
  return { marked: marking.length, more };
}

/**
 * The one recount of this repository's fork count (forks migration 9): its fork rows checked against
 * the directory, a page a step, and those it no longer has marked gone. Before migration 8 a parent
 * wasn't told of a fork's deletion, so those rows were counted. `after`: the last fork id checked.
 */
interface ForksRecountMessage {
  readonly type: "forks/recount";
  readonly after: number;
}

/** Fork rows one recount step checks: the directory's MAX_LOOKUP, one call. */
const RECOUNT_PAGE = 100;

/** A fork younger than this may not be in the directory yet (its row is settled after it's made): left as it is. */
const RECOUNT_SETTLED_MS = 60 * 60 * 1000;

/**
 * Once per repository, at a wake: queue the recount where it has fork rows, else mark it done.
 * Nothing here may stop a repository from starting: a throw is logged and the next wake tries again.
 */
function recountBackfill(context: Repo.Context, now: number): void {
  const { sql } = context;
  try {
    if (!ForksSql.recountDue(sql)) return;
    context.storage.transactionSync(() => {
      ForksSql.setRecounted(sql);
      if (ForksSql.selectLiveForks(sql, 0, 1).length > 0)
        QueueSql.ensure(
          sql,
          { type: "forks/recount", after: 0 } satisfies ForksRecountMessage,
          { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
        );
    });
  } catch (error) {
    console.error(
      "forks: the recount wasn't queued:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** One step of forks/recount: ≤ RECOUNT_PAGE rows against the directory (1 call), the next page queued. */
async function recountStep(
  context: Repo.Context,
  message: ForksRecountMessage,
  now: number,
): Promise<void> {
  const { sql } = context;
  const page = ForksSql.selectLiveForks(sql, message.after, RECOUNT_PAGE);
  if (page.length === 0) return;
  const live = await context.ports.directory.liveRepos(
    page.map((f) => f.repoId),
  );
  const last = page[page.length - 1]?.repoId ?? message.after;
  context.storage.transactionSync(() => {
    for (const f of page)
      if (!live.has(f.repoId) && f.createdAt < now - RECOUNT_SETTLED_MS)
        ForksSql.markForkGone(sql, f.repoId, true);
    if (page.length === RECOUNT_PAGE)
      QueueSql.enqueue<ForksRecountMessage>(
        sql,
        { type: "forks/recount", after: last },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
  });
}

export type {
  ForksRecountMessage as RecountMessage,
  ForksHeadGoneMessage as HeadGoneMessage,
  ForksCopyRefsMessage as CopyRefsMessage,
  ForksSyncOutgoingMessage as SyncOutgoingMessage,
  ForksFollowMessage as FollowMessage,
};
export {
  recountBackfill,
  recountStep,
  addPacks,
  borrowedFor,
  loanFor,
  copyRefsStep,
  tellBases,
  telling,
  followStep,
  headGone,
  headGoneStep,
  headPushed,
  synchronized,
  syncOutgoingStep,
  headKeys,
  initFork,
  lend,
  listForks,
  readersOf,
  refsPage,
  snapshot,
};
