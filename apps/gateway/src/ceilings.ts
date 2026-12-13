/**
 * Each Durable Object's and entrypoint's ceiling: the most subrequests one invocation (an alarm,
 * a fetch, an RPC call) may make (src/budget.ts budgetEntryPoints).
 */
export const CEILINGS = {
  Repo: 1000,
  Account: 1000,
  Registry: 1000,
  Inbox: 1000,
  Tenant: 1000,
  Engine: 1000,
  EngineEgress: 1000,
  Runner: 1000,
  RunnerEgress: 1000,
} as const;
