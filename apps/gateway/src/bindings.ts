/** How a binding's calls are counted against the subrequest budget (src/budget.ts). */
export type BindingKind = "durable-object" | "r2" | "service" | "d1";

/** How src/budget.ts counts each binding; any other object binding counts every call. */
// Queue producers are listed as services: every send and sendBatch counts one.
export const BINDINGS: Record<string, BindingKind> = {
  REPO: "durable-object",
  ACCOUNT: "durable-object",
  INBOX: "durable-object",
  TENANT: "durable-object",
  RUNNER_QUEUE: "durable-object",
  EngineDomain: "durable-object",
  RunnerDomain: "durable-object",
  // The directory (src/directory/): one per statement run or batch.
  accounts: "d1",
  packs: "r2",
  WebService: "service",
  EVENTS: "service",
  INDEX_QUEUE: "service",
  CI_QUEUE: "service",
  COLLAB_QUEUE: "service",
  NOTIFY_QUEUE: "service",
  NotifyDeliverQueue: "service",
  WakeQueue: "service",
  HOOKS_QUEUE: "service",
  HookDeliveriesQueue: "service",
  PUSHED_QUEUE: "service",
  SEARCH_INDEX: "service",
  // Rate limits: anonymous API callers (auth/authorize.ts), one call each.
  AnonLimiter: "service",
  // Anonymous git, per IP (auth/authorize.ts chargeDeferred): one of the two, one call.
  GitLimiter: "service",
  GitStartLimiter: "service",
  // Push hooks (src/pushhooks/): each Loader get, with the one call to the Worker it returns, is one.
  HookLoader: "service",
};
