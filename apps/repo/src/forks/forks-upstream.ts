// A fork's merge-upstream (GitHub's sync fork, forks.md "merge-upstream"): bring one branch up to
// its parent's. The parent lends its keys and the branch's tip; packs this fork doesn't list yet
// are borrowed through the ledger and listed for good, since the branch will reference their
// objects. The engine then merges the parent's tip in, fast-forwarding when it can, so a branch
// that diverged gets a merge commit, as on GitHub. Like a pull's merge (merge-path.ts), the merge's
// pack key is held as a receive under the payer's reservation, and one transaction moves the ref,
// records the pack and settles.
//
// Subrequests, a fixed bound: can() 1, the parent's loan 1, the ledger's borrow ≤1, the Tenant's
// reserve 1, the engine's merge 1. ≤5.
import type { CodeActions } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { grantWith } from "../code/code-ops.ts";
import { storageKey } from "../git/git-fetch.ts";
import { identityOf, noreplyHost } from "../merge/merge-path.ts";
import * as JobsOps from "../packs/jobs-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import type * as Refs from "../refs/refs.ts";
import * as RefsOps from "../refs/refs-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { can } from "../repo/can.ts";
import type * as Engine from "../repo/engine-port.ts";
import { REQUEST_GRANT_MS } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Forks from "./forks.ts";
import * as ForksOps from "./forks-ops.ts";
import * as ForksSql from "./forks-sql.ts";

const HEADS = "refs/heads/";

type EngineMerge = CodeActions["merge"]["answer"];

const invalid = (field: string, message: string): never => {
  throw new HttpError({
    status: 422,
    type: "validation",
    message: field + ": " + message,
  });
};

const conflict = (message: string): never => {
  throw new HttpError({ status: 409, type: "conflict", message });
};

/** The receive a merge's pack is written under: its id and key, held until settled or expired. */
interface UpstreamReceive {
  readonly id: string;
  readonly key: string;
}

/**
 * POST /forks/merge-upstream, in a fork: the caller may write `branch` (can(), 1). "none" when the
 * branch has the parent's tip already, "fast-forward" when it moved to it, "merge" when the engine
 * made a merge commit of the two. 409 on conflicts (nothing changes), or when the branch moved
 * meanwhile; 422 when this isn't a fork or the parent has no such branch; 404 no branch here.
 */
async function mergeUpstream(
  access: Repo.ContextAccess,
  branch: string,
  now: number,
): Promise<Forks.MergedUpstream> {
  const ref = HEADS + branch;
  const { subject } = await can(access, "contents:write", { ref });
  const { context } = access;
  // The parent is read for the caller, who must read it there now (a fork outlives its owner's access).
  if (subject.accountId === null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "merge-upstream reads the parent for a person or an agent",
    });
  const reader: Repo.Actor = {
    accountId: subject.accountId,
    ownerId: subject.ownerId,
  };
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
    reader,
  );
  if (upstream === "unreadable")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "you can't read this fork's parent repository",
    });
  if (upstream === "refused")
    return invalid("repository", "the parent isn't in this fork's network");
  const theirs = upstream.tip ?? null;
  if (theirs === null)
    return invalid("branch", "the parent has no branch " + branch);
  const done = (
    mergeType: Forks.MergedUpstream["mergeType"],
  ): Forks.MergedUpstream => ({ mergeType, branch, parentId });
  if (theirs === ours) return done("none");

  const listed = new Set(PacksSql.select(context.sql).map((p) => p.key));
  const fresh = (upstream.packs ?? []).filter((p) => !listed.has(p.key));
  if (fresh.length > 0) {
    await context.ports.forks.borrow(
      networkId,
      context.entity.repoId,
      fresh.map((p) => p.key),
    );
    context.storage.transactionSync(() =>
      ForksOps.addPacks(context.sql, fresh, now),
    );
  }

  const receive = await hold(context);
  const login = subject.login ?? "githost";
  const identity = identityOf(
    login,
    subject.accountId,
    noreplyHost(context.env.PUBLIC_ORIGIN),
  );
  // The parent's packs are this fork's now (listed above), so the grant needs no loan or carry.
  const r = await context.ports.engine.code<EngineMerge>(
    await grantWith(context, subject.accountId, "push", []),
    "merge",
    {
      key: receive.key,
      ours,
      theirs,
      method: "merge",
      fastForward: true,
      dryRun: false,
      message: `Merge branch '${branch}' of its parent repository into ${branch}`,
      ...identity,
      now: Math.floor(now / 1000),
    },
  );

  const write: Refs.Write = {
    act: allowed.act,
    reason: "merge",
    session: null,
    chain: subject.chain,
    login: subject.login,
  };
  const outcome = context.storage.transactionSync(() =>
    land(access, receive, r, ref, ours, write),
  );
  if (typeof outcome === "string") return conflict(outcome);
  return done(outcome.mergeType);
}

/** Reserve with the payer's Tenant (1) and hold the merge's pack key as a receive. */
async function hold(context: Repo.Context): Promise<UpstreamReceive> {
  const repo = context.entity;
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: 0,
    use: "push",
  });
  if (!held.ok)
    throw new HttpError({
      status: 403,
      type: "over-limit",
      message: held.message,
    });
  const now = Date.now();
  const id = crypto.randomUUID();
  const key =
    storageKey(repo.repoId) +
    "/" +
    String(now) +
    "-" +
    crypto.randomUUID() +
    ".pack";
  const exp = now + REQUEST_GRANT_MS;
  context.storage.transactionSync(() => {
    PacksSql.insertReceive(context.sql, {
      id,
      packKey: key,
      reservation: held.reservationId,
      exp,
      sealHash: null,
      startedAt: now,
    });
    QueueSql.enqueue<PacksActor.ReceiveExpireMessage>(
      context.sql,
      { type: "packs/receive-expire", id },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: exp },
    );
  });
  return { id, key };
}

/**
 * Inside one transaction: the receive taken, the branch unmoved, the ref update (RefsOps.apply, the
 * one door), the merge commit's provenance, the pack and its settle. A refusal ends the receive
 * (its pack garbage, its reservation released) and answers why, so nothing is thrown inside.
 */
function land(
  access: Repo.ContextAccess,
  held: UpstreamReceive,
  r: Engine.Answer<EngineMerge>,
  ref: string,
  ours: Repo.Oid,
  write: Refs.Write,
): { readonly mergeType: Forks.MergedUpstream["mergeType"] } | string {
  const { context } = access;
  const { sql } = context;
  const now = Date.now();
  const receive = PacksSql.takeReceive(sql, held.id);
  if (receive === undefined) return "this merge took too long; try it again";
  const end = (why: string, reason: string): string => {
    PacksActor.expireReceive(context, receive, reason, now);
    return why;
  };
  if (!r.ok) {
    if (r.status === 422 || r.status === 409)
      return end(r.message, "merge refused");
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: r.message,
    });
  }
  const out = r.value;
  if (out.conflicts.length > 0)
    return end(
      "There are merge conflicts with the parent's branch: merge it by hand",
      "conflicts",
    );
  if (RefsSql.select(sql, ref)?.oid !== ours)
    return end("the branch moved meanwhile: try again", "branch moved");
  if (out.method !== "up-to-date") {
    const [moved] = RefsOps.apply(
      access,
      [{ name: ref, old: ours, new: out.oid, forced: false }],
      write,
      now,
      true,
    );
    if (moved?.ok !== true)
      return end(moved?.reason ?? "the branch moved meanwhile", "ref refused");
    if (out.method === "merge")
      ProvenanceSql.recordCommits(
        sql,
        [out.oid],
        write,
        RefsSql.lastLogSeq(sql),
        now,
        "push",
        ref,
      );
  }
  const pack = out.pack;
  if (pack === undefined || pack.objects === 0) {
    PacksSql.insertGarbage(sql, receive.packKey, "no pack written", now);
    PacksActor.enqueueSettle(context, receive, 0);
  } else {
    PacksSql.insert(
      sql,
      {
        key: receive.packKey,
        objects: pack.objects,
        bytes: pack.bytes,
        // Its objects may repeat the packs it was merged from: counted as duplicating.
        duplicates: 1,
        agent: write.by === null ? "fork" : String(write.by.accountId),
        cut: null,
        merged: null,
      },
      null,
      now,
    );
    JobsOps.noteInsert(sql, now);
    PacksActor.enqueueSettle(context, receive, pack.bytes);
  }
  return {
    mergeType:
      out.method === "up-to-date"
        ? "none"
        : out.method === "fast-forward"
          ? "fast-forward"
          : "merge",
  };
}

export { mergeUpstream };
