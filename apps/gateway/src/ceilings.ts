/**
 * Each Durable Object's and entrypoint's ceiling: the most subrequests one invocation (an alarm
 * turn, a fetch, an RPC call) may make (src/counted.ts). ARCHITECTURE.md "Subrequest budgets" has
 * each class's worst case, and why it can't grow. Enforced where SUBREQUEST_BUDGET is "enforce"
 * (serve, test:api's audit of every invocation); counted and logged past it elsewhere.
 */
export const CEILINGS = {
  // Alarm: a normal turn ≤ 27; the record's and the check archive's turns ≤ 2 and ≤ 20.
  // RPC: commitFiles ≤ 28 (COMMIT_TRIES 4 × 7, or JUDGED_TRIES 3 × 9 when push hooks judge it);
  // update ≤ 10 (push hooks on a write route's ref: an engine call and a Loader call);
  // everything else ≤ 8.
  Repo: 32,
  // Alarm ≤ 26: one page of paged work (≤ 12), the outbox (≤ 3), billing's drain (≤ 10).
  // RPC: revokeTree ≤ 14.
  Account: 32,
  // Alarm ≤ 16 (the mirror's rounds), + ≤ 9 once for D1 migrations; RPC: sync ≤ 25, writes ≤ 8.
  Registry: 32,
  // Alarm ≤ 11: DELIVER_HOMES receives, the facts query, forgetFacts, the reach page.
  Tenant: 16,
  // Alarm ≤ 9: settle's one readersOf, then the push pass's PUSH_PER_TURN sends, one fetch each.
  // RPC ≤ 1: deliver settles inline (one readersOf) only with NOTIFY_SETTLE=0; else local storage.
  Inbox: 16,
  // No binding calls: it starts its container and forwards to it.
  Engine: 16,
  Runner: 16,
  // The containers' egress: one /internal route each, bounded as the Worker's are (BUDGET).
  EngineEgress: 16,
  RunnerEgress: 16,
} as const;
