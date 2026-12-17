// A deletion's or forced update's mark cleared by a reach check (cover-flight.md, "a `moved` mark
// cleared by a reach check").
//
// A ref that moves away from a tip leaves that tip reached only by its kept tip, which no clone may
// be streamed, so every visible pack is marked `moved:<tip>` (ReclaimOps.noteHidden) and isn't
// streamed whole. On a busy repository a branch is deleted every few minutes, almost always one
// that landed, whose tip main still reaches. If the refs as they are now reach the tip, everything it
// reached is still reached, so the packs hold nothing they didn't hold reachably before: the mark
// goes. A later move away from what reaches it is a row of its own, marking again, so it's checked in
// its turn.
//
// Sound as long as a mark is only ever cleared for the very tip that was shown reached (rev-auth): a
// ref deleted between the engine's answer and the clear marked its own tip, which stays. A tip kept
// again in that window keeps its mark too (keptSince). What reaches counts only refs whose own move
// away marks again: the refs table, less the merge queue's (RefsSql.keeps) and pull heads (moved or
// let go with no ref write).

import type { CodeActions } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import { grantFor } from "../git/git-fetch.ts";
import * as GitSql from "../git/git-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as PacksSql from "./packs-sql.ts";
import { lazyFor } from "./readable-ops.ts";

/** packs/moved-reach: whether the refs as they are reach the tips packs are marked `moved:` for. */
interface MovedReachMessage {
  readonly type: "packs/moved-reach";
}

/** Most tips one check asks about, one engine call each. More are asked in the next turn. */
const MAX_MOVED_REACH = 8;

/** pack_work's mark that a check is queued. */
const WORK = "moved-reach";

/** Refs whose move away leaves no mark (RefsSql.keeps), or that move with no ref write at all. */
const UNMARKED = ["refs/heads/gh-readonly-queue/", "refs/pull/"];

/** A check of the marked tips, queued if none is: in the caller's transaction. */
function ask(sql: SqlStorage, now: number): void {
  if (PacksSql.markWork(sql, WORK, now))
    QueueSql.enqueue<MovedReachMessage>(
      sql,
      { type: "packs/moved-reach" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
}

/**
 * packs/moved-reach: up to MAX_MOVED_REACH tips packs are marked `moved:` for, one engine `reach` each
 * against every tip of a ref whose own move away marks again. A tip reached loses its mark, unless a
 * ref moved away from it again meanwhile. A tip not reached, or one the engine couldn't say of, is
 * folded into MOVED_TIP, left to the scan as every mark was before. An engine that couldn't be asked
 * leaves the rest as they are, for the next move's check. Never throws.
 */
async function reach(
  context: Repo.Context,
  _message: MovedReachMessage,
): Promise<void> {
  const { sql } = context;
  const asked = context.storage.transactionSync(() => {
    PacksSql.clearWork(sql, WORK);
    const tips = PacksSql.selectMovedTips(sql, MAX_MOVED_REACH + 1);
    if (tips.length === 0) return undefined;
    const reachers = [
      ...new Set(
        GitSql.selectAdvertised(sql, context.entity.repoId, undefined, false)
          .filter((r) => !UNMARKED.some((p) => r.name.startsWith(p)))
          .map((r) => r.oid),
      ),
    ];
    return {
      tips: tips.slice(0, MAX_MOVED_REACH),
      more: tips.length > MAX_MOVED_REACH,
      reachers,
      seq: RefsSql.selectLogSeq(sql),
      packs: PacksSql.select(sql),
    };
  });
  if (asked === undefined) return;
  const started = Date.now();
  const reached: string[] = [];
  const folded: string[] = [];
  let stopped: string | undefined;
  try {
    const granted = {
      ...(await grantFor(context, "code", null, asked.packs)),
      lazy: lazyFor(context, asked.packs),
    };
    for (const tip of asked.tips) {
      const r = await context.ports.engine.code<CodeActions["reach"]["answer"]>(
        granted,
        "reach",
        { oid: tip, tips: asked.reachers },
      );
      (r.ok && r.value.known ? reached : folded).push(tip);
    }
  } catch (error) {
    stopped = error instanceof Error ? error.message : String(error);
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const kept = context.storage.transactionSync(() => {
    // Kept again since the refs were read: that move marked the packs anew, and nothing here
    // shows the tip reached after it.
    const again = RefsSql.keptSince(sql, asked.seq, reached);
    PacksSql.clearMoved(
      sql,
      reached.filter((t) => !again.has(t)),
      "reached",
    );
    PacksSql.clearMoved(sql, folded, "folded");
    if (asked.more && stopped === undefined) ask(sql, Date.now());
    return again.size;
  });
  console.info(
    `packs: moved reach: ${String(reached.length + folded.length)} checked in ${seconds} s, ` +
      `${String(reached.length - kept)} cleared, ${String(folded.length)} left to the scan` +
      (kept > 0 ? `, ${String(kept)} moved away from again` : "") +
      (stopped === undefined ? "" : `; stopped: ${stopped}`),
  );
}

export type { MovedReachMessage };
export { ask, MAX_MOVED_REACH, reach };
