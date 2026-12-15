// The repo Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's
// list"). It declares the shared D1 databases (it writes repositories to `directory` and is the
// only writer of `facts`; auth writes accounts to `directory`). It will consume the queues whose
// Domains it defines (system-design.md: consumers run where what they write is defined); none has
// its handler yet (config/workers.ts QUEUES).
import {
  NONE,
  VERIFY_VARS,
  type QueueProducer,
  type ResourcesOf,
  LOCAL_ORIGIN,
} from "../../config/resources.ts";
import { maxSubrequests } from "./src/routes.ts";

/** What repo sends: its own queues, and what it tells Account (consumed in auth). */
const PRODUCED: readonly QueueProducer[] = [
  { binding: "EVENTS", queue: "githost-events" },
  { binding: "INDEX_QUEUE", queue: "githost-index" },
  { binding: "CI_QUEUE", queue: "githost-ci" },
  { binding: "COLLAB_QUEUE", queue: "githost-collab" },
  { binding: "PUSHED_QUEUE", queue: "githost-pushed" },
  { binding: "NOTIFY_QUEUE", queue: "githost-notify" },
  { binding: "NotifyDeliverQueue", queue: "githost-notify-deliver" },
  { binding: "HOOKS_QUEUE", queue: "githost-hooks" },
  { binding: "HookDeliveriesQueue", queue: "githost-hook-deliveries" },
  { binding: "SEARCH_INDEX", queue: "githost-search" },
  { binding: "WakeQueue", queue: "githost-wake" },
  { binding: "SessionMovedQueue", queue: "githost-session-moved" },
];

export const resources: ResourcesOf = (mode) => {
  const local = mode !== "production";
  return {
    ...NONE,
    d1: [
      {
        binding: "directory",
        name: "githost-directory",
        id: local ? "local-directory" : undefined,
        migrationsDir: "../../packages/directory/migrations/directory",
      },
      {
        binding: "facts",
        name: "githost-facts",
        id: local ? "local-facts" : undefined,
        migrationsDir: "../../packages/directory/migrations/facts",
      },
    ],
    kv: [
      {
        binding: "rendered",
        name: "githost-rendered",
        id: local ? "local-rendered" : undefined,
      },
    ],
    uses: [{ owner: "engine", kind: "r2", binding: "packs" }],
    queues: {
      producers: PRODUCED,
      // None yet: each queue's consumer comes with its port, its handler and its bound in
      // src/routes.ts CONSUMERS (config/workers.ts QUEUES `unconsumed`).
      consumers: [],
    },
    secrets: ["SERVICE_KEYS", "DATA_KEYS", "VAPID_KEYS"],
    // Its worst route, consumer batch or alarm (src/routes.ts).
    subrequests: maxSubrequests(),
    // VAPID_SUBJECT: the operator's contact (`mailto:` or `https:`) that Web Push names; "" is
    // unset, and nothing is pushed.
    vars: {
      ...VERIFY_VARS,
      PUBLIC_ORIGIN: LOCAL_ORIGIN,
      VAPID_SUBJECT: "",
    },
  };
};
