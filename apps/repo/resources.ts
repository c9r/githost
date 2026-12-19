// The repo Worker's resources (config/resources.ts; program design/secrets.md, "Each Worker's
// list"). It declares the shared D1 databases (it writes repositories to `directory` and is the
// only writer of `facts`; auth writes accounts to `directory`). It consumes the queues whose
// Domains it defines (system-design.md: consumers run where what they write is defined), each as
// its route table bounds it (src/routes.ts CONSUMERS).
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
  { binding: "HookDeliveriesQueue", queue: "githost-hook-deliveries" },
  { binding: "WakeQueue", queue: "githost-wake" },
  { binding: "SessionMovedQueue", queue: "githost-session-moved" },
  { binding: "MemberLeftQueue", queue: "githost-member-left" },
  { binding: "UsageNoticeQueue", queue: "githost-usage-notice" },
  { binding: "CredentialLeakedQueue", queue: "githost-credential-leaked" },
  { binding: "ModStartQueue", queue: "githost-mod-start" },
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
          // Where every queue ends has nowhere further to send.
          c.queue === DEAD ? undefined : DEAD,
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
      // Every host the instance answers on, comma-separated, which no saved key is sent to (keys-ops
      // requireElsewhere); an instance's config derives it (config/worker-config.ts ownHostsOf). "" locally:
      // PUBLIC_ORIGIN's host alone.
      OWN_HOSTS: "",
      VAPID_SUBJECT: "",
      // A stand-in push service's origin, for tests (src/inbox/push/push-service.ts): "" is the browser
      // vendors' alone, as every deploy has it.
      PUSH_ORIGINS: "",
      // The inbox's settle waits as a factor of production's (src/inbox/slots/slots-ops.ts
      // settleFactor), for local suites that wait on what settles: "" is production's, as every
      // deploy has it.
      NOTIFY_SETTLE: "",
      // What a saved key is sealed to, the engine's public half (config/keys.ts). "": none is kept.
      KEYS_PUBLIC_KEYS: "",
      // Imports' direct parts (src/imports): "" is unset, and parts come through RepoService.
      R2_S3_ENDPOINT: "",
      R2_BUCKET: "",
      // How many readers build fetches (src/git/readers.ts); "" or "0": none, each repository's
      // EngineDomain builds its own.
      ENGINE_READERS: "",
    },
  };
};
