// A pull request's turns: the author speaks by pushing (a revision past the first) or commenting,
// anyone else by commenting or reviewing. waitingOn (pulls/store.ts) orders them by `at`, so each
// turn is stamped strictly after every earlier one on its pull request. Workers time doesn't
// advance during a request's synchronous work, and fast agents answer within a millisecond, so
// `Date.now()` alone ties: a reply as old as the review it answers left the pull waiting on its
// author. The stamp is the clock, or one past the latest turn when the clock hasn't moved past it.
import type { SqlStorage } from "@cloudflare/workers-types";

/** The `at` for a new turn on pull request `n`: `now`, or one millisecond past its latest turn. */
export function turnAt(sql: SqlStorage, n: number, now: number): number {
  const last =
    sql
      .exec<{ at: number | null }>(
        "SELECT MAX(at) AS at FROM (SELECT MAX(at) AS at FROM comments WHERE review = ?1 UNION ALL SELECT MAX(at) FROM verdicts WHERE review = ?1 UNION ALL SELECT MAX(at) FROM revisions WHERE review = ?1)",
        n,
      )
      .one().at ?? 0;
  return Math.max(now, last + 1);
}
