// Landing on a branch what the engine made of it and another branch's tip: a fork's merge-upstream
// (forks-upstream.ts) and a pull's update-branch (update-branch.ts). `hold` reserves with the payer
// and holds the pack's key as a receive before the engine writes it; `land`, inside the caller's one
// transaction, moves the branch and records the pack, or ends the receive. The caller judges the
// write before: can(), path grants, push protection and the push hooks.
import type { CodeActions } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as Acts from "../acts/acts.ts";
import { storageKey } from "../git/git-fetch.ts";
import * as JobsOps from "../packs/jobs-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as PushHooksWrite from "../pushhooks/pushhooks-write.ts";
import type { Verdict } from "../pushhooks/pushhooks.ts";
import { ZERO_OID } from "../refs/refs.ts";
import type * as Refs from "../refs/refs.ts";
import * as RefsOps from "../refs/refs-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Engine from "../repo/engine-port.ts";
import { REQUEST_GRANT_MS } from "../repo/mint.ts";
import { overLimit } from "../repo/over-limit.ts";
import type * as Repo from "../repo/repo.ts";

type EngineMerge = CodeActions["merge"]["answer"];

/** The receive a pack is written under: its id and key, held until settled or expired. */
interface Receive {
  readonly id: string;
  readonly key: string;
}

/** The branch's move, and what judged it. */
interface Move {
  readonly ref: string;
  /** The branch's tip as it was read; undefined: there was none. */
  readonly ours: Repo.Oid | undefined;
  readonly write: Refs.Write;
  /** The branch requires linear history, so it takes no merge commit: what to do instead. */
  readonly linear: string | null;
  readonly verdict: Verdict | null;
  /** The new tip doesn't contain the old one (a rebase). */
  readonly forced: boolean;
  /** What of the branch's rule can() let the writer past (CanAnswer.skipped). */
  readonly skipped?: readonly string[] | undefined;
  /** What to say when the two conflict. */
  readonly conflicts: string;
}

/** Reserve with the payer's Tenant (1) and hold the merge's pack key as a receive. */
async function hold(context: Repo.Context): Promise<Receive> {
  const repo = context.entity;
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: 0,
    use: "push",
  });
  if (!held.ok) throw overLimit(held);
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
  held: Receive,
  r: Engine.Answer<EngineMerge>,
  move: Move,
): { readonly method: EngineMerge["method"] } | string {
  const { ref, ours, write, verdict, forced } = move;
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
  if (out.conflicts.length > 0) return end(move.conflicts, "conflicts");
  if (RefsSql.select(sql, ref)?.oid !== ours)
    return end("the branch moved meanwhile: try again", "branch moved");
  // A push of a merge commit here is refused (required_linear_history holds for everyone).
  if (move.linear !== null && out.method === "merge")
    return end(
      "protected: merge commits are not allowed (required_linear_history); " +
        move.linear,
      "linear history",
    );
  const old = ours ?? ZERO_OID;
  if (out.method !== "up-to-date") {
    const [moved] = RefsOps.apply(
      access,
      [{ name: ref, old, new: out.oid, forced, skipped: move.skipped }],
      write,
      now,
      true,
    );
    if (moved?.ok !== true)
      return end(moved?.reason ?? "the branch moved meanwhile", "ref refused");
    // The hooks' runs, and a registration the sync brings; a registration changed since judging
    // throws 409, rolling this transaction back.
    PushHooksWrite.commitWrite(
      access,
      verdict,
      { act: write.act, ref, old, new: out.oid, pull: null },
      now,
    );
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
    else if (out.method === "rebase")
      ProvenanceSql.recordRewrites(
        sql,
        out.rewritten,
        write,
        RefsSql.lastLogSeq(sql),
        now,
        ref,
      );
    RefsOps.recordPushed(
      access,
      { ref, old, new: out.oid },
      write,
      now,
      forced,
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
        agent: String(Acts.actorOf(write.act)?.accountId ?? "fork"),
        cut: null,
        merged: null,
      },
      // Its objects may repeat the packs it was merged from.
      PacksSql.UNCOUNTED,
      now,
    );
    JobsOps.noteInsert(sql, now);
    PacksActor.enqueueSettle(context, receive, pack.bytes);
  }
  return { method: out.method };
}

export type { EngineMerge, Move, Receive };
export { hold, land };
