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
import * as RecordEvent from "../events/record.ts";
import * as PacksSql from "../packs/packs-sql.ts";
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
  if (
    req.fork.visibility === "public" &&
    context.entity.visibility !== "public"
  )
    return invalid("visibility", "a fork of a private repository is private");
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
      visibility: req.fork.visibility,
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
function lend(
  context: Repo.Context,
  base: number,
  networkId: number,
): Forks.Lent {
  if (
    base === context.entity.repoId ||
    ForksSql.selectNetwork(context.sql) !== networkId
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "not in that fork network",
    });
  return { keys: lent(context.sql).map((p) => p.key) };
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
  return headKeys(context, pull.headRepoId);
}

/** Head repository `headRepoId`'s live keys, lent to this one; 422 outside this network. */
async function headKeys(
  context: Repo.Context,
  headRepoId: number,
): Promise<readonly string[]> {
  const networkId = ForksSql.selectNetwork(context.sql);
  const keys =
    networkId === undefined
      ? "refused"
      : await context.ports.forks.lend(
          headRepoId,
          context.entity.repoId,
          networkId,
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

export type { ForksCopyRefsMessage as CopyRefsMessage };
export {
  borrowedFor,
  copyRefsStep,
  headKeys,
  initFork,
  lend,
  listForks,
  refsPage,
  snapshot,
};
