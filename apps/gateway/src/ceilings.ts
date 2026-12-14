/**
 * Each Durable Object's and entrypoint's ceiling: the most subrequests one invocation (an alarm
 * turn, a fetch, an RPC call) may make (src/counted.ts). ARCHITECTURE.md "Subrequest budgets" has
 * each class's worst case, and why it can't grow. Enforced where SUBREQUEST_BUDGET is "enforce"
 * (serve, test:api's audit of every invocation); counted and logged past it elsewhere.
 */
export const CEILINGS = {
  // Alarm: a normal turn ≤ 28; the record's and the check archive's turns ≤ 2 and ≤ 20.
  // RPC: commitFiles ≤ 28 (COMMIT_TRIES 4 × 7, or JUDGED_TRIES 3 × 9 when push hooks judge it);
  // update ≤ 10 (push hooks on a write route's ref: an engine call and a Loader call);
  // pushedFiles ≤ 28: one conversation commit (commitFiles) of a pushed hook's comments on issue files;
  // everything else ≤ 8.
  Repo: 32,
  // Alarm ≤ 27: one page of paged work (≤ 12), the outbox (≤ 3), billing's drain (≤ 10), and
  // the transcripts retention pass's one batched R2 delete.
  // RPC: revokeTree ≤ 14.
  Account: 32,
  // Alarm ≤ 16 (the mirror's rounds), + ≤ 9 once for D1 migrations; RPC: sync ≤ 25, writes ≤ 8.
  Registry: 32,
  // Alarm ≤ 14: DELIVER_HOMES receives, the facts query, forgetFacts, the reach page, and a resync
  // page or the quiet-loss check's CHECK_CALLS (3) sources.
  Tenant: 16,
  // The Tenant rebuilt as a Domain (src/tenant/): its edge's routes make none so far; its alarm
  // drains what the declared costs allow (src/queue).
  TenantDomain: 16,
  // Alarm ≤ 10: settle's one readersOf, one wake (events/wake.ts: settle's or the wake pass's,
  // never both), then the push pass's PUSH_PER_TURN sends, one fetch each.
  // RPC ≤ 2: deliver settles inline (one readersOf, one wake) only with NOTIFY_SETTLE=0; else
  // local storage. take ≤ 1 (the first after a wake says it took), asleep ≤ 1 (a wake).
  Inbox: 16,
  // Alarm ≤ 8: TELL_PER_ALARM moves told to agents' Account DOs. RPC ≤ 2: take, ack, state and
  // report tell TELL_INLINE (src/runners/runner-queue.ts).
  RunnerQueue: 16,
  // No binding calls: it starts its container and forwards to it.
  Engine: 16,
  Runner: 16,
  // The containers' egress: one /internal route each, bounded as the Worker's are (BUDGET).
  EngineEgress: 16,
  RunnerEgress: 16,
} as const;
