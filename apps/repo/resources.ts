// The repo Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's
// list"). It declares the shared D1 databases (it writes repositories to `directory` and is the
// only writer of `facts`; auth writes accounts to `directory`). It consumes the queues whose
// Domains it defines (system-design.md: consumers run where what they write is defined), each as
// its route table bounds it (src/routes.ts CONSUMERS); the rest wait for their ports
// (config/workers.ts QUEUES `unconsumed`).
import {
  DEAD,
  NONE,
  STREAM_CPU_MS,
  consumer,
  VERIFY_VARS,
  type QueueProducer,
  type ResourcesOf,
  LOCAL_ORIGIN,
} from "../../config/resources.ts";
import { CONSUMERS, maxSubrequests } from "./src/routes.ts";

/** Attempts before a message goes to githost-dead, by queue: what each consumer's port chose. */
const RETRIES: Readonly<Record<string, number>> = {
  "githost-pack-jobs": 10,
  // Its own backoff retries 5 times (webhooks-queue.ts BACKOFF), then acks; one more for a throw.
  "githost-hook-deliveries": 6,
};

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
  { binding: "MemberLeftQueue", queue: "githost-member-left" },
  { binding: "UsageNoticeQueue", queue: "githost-usage-notice" },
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
      {
        binding: "reads",
        name: "githost-reads",
        id: local ? "local-reads" : undefined,
      },
    ],
    uses: [{ owner: "engine", kind: "r2", binding: "packs" }],
    queues: {
      producers: PRODUCED,
      // Each as its route table bounds it: the batch, and each message's subrequests.
      consumers: CONSUMERS.map((c) =>
        consumer(
          mode,
          c.queue,
          c.maxBatchSize,
          c.maxBatchSize,
          RETRIES[c.queue] ?? 10,
          DEAD,
          c.subrequestsPerMessage,
        ),
      ),
    },
    secrets: [
      "SERVICE_KEYS",
      "DATA_KEYS",
      "VAPID_KEYS",
      "R2_ACCESS_KEY_ID",
      "R2_SECRET_ACCESS_KEY",
    ],
    required: ["SERVICE_KEYS", "DATA_KEYS", "VAPID_KEYS"],
    // Its worst route, consumer batch or alarm (src/routes.ts).
    subrequests: maxSubrequests(),
    // RepoService's /git/fetch pipes a streamed fetch's pack from EngineService to git.
    cpuMs: STREAM_CPU_MS,
    // VAPID_SUBJECT: the operator's contact (`mailto:` or `https:`) that Web Push names; "" is
    // unset, and nothing is pushed.
    vars: {
      ...VERIFY_VARS,
      PUBLIC_ORIGIN: LOCAL_ORIGIN,
      VAPID_SUBJECT: "",
      // Imports' direct parts (src/imports): "" is unset, and parts come through RepoService.
      R2_S3_ENDPOINT: "",
      R2_BUCKET: "",
    },
  };
};
