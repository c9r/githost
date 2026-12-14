import type { BindingKind } from "./budget";

/** How src/budget.ts counts each binding; any other object binding counts every call. */
// Queue producers are listed as services: every send and sendBatch counts one.
export const BINDINGS: Record<string, BindingKind> = {
  REGISTRY: "durable-object",
  REPO: "durable-object",
  ACCOUNT: "durable-object",
  INBOX: "durable-object",
  TENANT: "durable-object",
  RUNNER_QUEUE: "durable-object",
  ENGINE: "durable-object",
  RUNNER: "durable-object",
  // Global read copies (src/mirror.ts): one per statement run or batch.
  DB_ACCOUNTS: "d1",
  PACKS: "r2",
  WEB: "service",
  EVENTS: "service",
  INDEX_QUEUE: "service",
  CI_QUEUE: "service",
  COLLAB_QUEUE: "service",
  NOTIFY_QUEUE: "service",
  NOTIFY_DELIVER: "service",
  WAKE: "service",
  HOOKS_QUEUE: "service",
  HOOK_DELIVERIES: "service",
  PUSHED_QUEUE: "service",
  SEARCH_INDEX: "service",
  // Rate limits: anonymous API callers (auth/authorize.ts), one call each.
  ANON_LIMITER: "service",
  // Push hooks (src/pushhooks/): each Loader get, with the one call to the Worker it returns, is one.
  LOADER: "service",
};
