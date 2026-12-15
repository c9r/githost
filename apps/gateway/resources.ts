// The gateway's resources as plain data: what cloudflare.config.ts binds and `pnpm selfhost`
// provisions. Node imports this module directly (scripts/selfhost/instance.ts), with no cf-worker
// import attributes, so it holds data and types only.
//
// `resources(mode)` is a local build's, or production's with its batch sizes and Containers. An
// instance's own resources come resolved from scripts/selfhost (names prefixed, D1 ids set, images
// pinned), in the same shape, and the config takes those over these.

/** A D1 database. Its migrations are applied by applyD1 (src/d1-schema.ts): locally by serve and the tests, in production by the post-deploy /-/setup/migrate. */
export interface D1Resource {
  readonly binding: string;
  readonly name: string;
  readonly id?: string | undefined;
  /** Its migration files, relative to apps/gateway. */
  readonly migrationsDir: string;
}

export interface R2Resource {
  readonly binding: string;
  readonly name: string;
}

export interface QueueProducer {
  readonly binding: string;
  readonly queue: string;
}

export interface QueueConsumer {
  readonly queue: string;
  readonly maxBatchSize: number;
  readonly maxBatchTimeout: number;
  readonly maxRetries: number;
  readonly deadLetterQueue?: string | undefined;
}

/** A Container application, attached to the Durable Object class `className`. */
export interface ContainerResource {
  /** The Container application's name, per instance. */
  readonly name: string;
  readonly className: string;
  /** The binding the class is reached through (env.ts). */
  readonly binding: string;
  /** The image's key, as the registry repository's. */
  readonly key: string;
  readonly dockerfile: string;
  readonly buildContext: string;
  /** A registry reference by digest; absent, the image is built from `dockerfile`. */
  readonly image?: string | undefined;
}

export interface ServiceResource {
  readonly binding: string;
  readonly service: string;
  readonly entrypoint?: string | undefined;
}

export interface RateLimitResource {
  readonly binding: string;
  readonly namespaceId: string;
  readonly limit: number;
  readonly period: 10 | 60;
}

export interface GatewayResources {
  readonly d1: readonly D1Resource[];
  readonly r2: readonly R2Resource[];
  readonly queues: {
    readonly producers: readonly QueueProducer[];
    readonly consumers: readonly QueueConsumer[];
  };
  readonly containers: readonly ContainerResource[];
  readonly services: readonly ServiceResource[];
  readonly ratelimits: readonly RateLimitResource[];
  /** Secret names, each declared as `bindings.secret()` in production. */
  readonly secrets: readonly string[];
}

/** The modes a build takes: `cf build --mode local` (serve, tests) or `--mode production`. */
export type Mode = "local" | "production";

const DEAD = "githost-dead";

/** Each queue's consumer: [queue, batch size locally, in production, retries, dead letters]. */
const CONSUMERS: readonly (readonly [
  string,
  number,
  number,
  number,
  string | undefined,
])[] = [
  ["githost-events", 50, 4, 10, DEAD],
  ["githost-index", 100, 6, 10, DEAD],
  ["githost-ci", 10, 8, 5, DEAD],
  ["githost-collab", 1, 1, 10, DEAD],
  ["githost-pushed", 1, 1, 10, DEAD],
  ["githost-notify", 10, 6, 10, DEAD],
  ["githost-notify-deliver", 10, 10, 10, DEAD],
  // Wakes are worth nothing late: no dead letters.
  ["githost-wake", 2, 2, 3, undefined],
  ["githost-hooks", 5, 5, 10, DEAD],
  ["githost-hook-deliveries", 4, 4, 10, DEAD],
  ["githost-search", 2, 2, 10, undefined],
  [DEAD, 8, 8, 10, undefined],
];

/** The secrets an instance declares; locally each is a text var serve fills in. */
export const SECRETS: readonly string[] = [
  "ACCEPTANCE_TOKEN",
  "SETUP_TOKEN",
  "INTERNAL_SECRET",
  "JOB_TOKEN_KEYS",
  "CI_SECRETS_KEYS",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "AUTH_SECRET",
  "AUTH_GITHUB_CLIENT_SECRET",
  "AUTH_GOOGLE_CLIENT_SECRET",
  "AUTH_OIDC_CLIENT_SECRET",
  "VAPID_KEYS",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
];

export function resources(mode: Mode): GatewayResources {
  const production = mode === "production";
  return {
    d1: [
      {
        binding: "accounts",
        name: "githost-accounts",
        id: production ? undefined : "local-accounts",
        migrationsDir: "migrations/d1-accounts",
      },
    ],
    r2: [{ binding: "packs", name: "githost-packs" }],
    queues: {
      producers: [
        { binding: "EVENTS", queue: "githost-events" },
        { binding: "INDEX_QUEUE", queue: "githost-index" },
        { binding: "CI_QUEUE", queue: "githost-ci" },
        { binding: "COLLAB_QUEUE", queue: "githost-collab" },
        { binding: "NOTIFY_QUEUE", queue: "githost-notify" },
        { binding: "NotifyDeliverQueue", queue: "githost-notify-deliver" },
        { binding: "WakeQueue", queue: "githost-wake" },
        { binding: "HOOKS_QUEUE", queue: "githost-hooks" },
        { binding: "HookDeliveriesQueue", queue: "githost-hook-deliveries" },
        { binding: "PUSHED_QUEUE", queue: "githost-pushed" },
        { binding: "SEARCH_INDEX", queue: "githost-search" },
      ],
      consumers: CONSUMERS.map(([queue, local, prod, maxRetries, dead]) => ({
        queue,
        maxBatchSize: production ? prod : local,
        // Locally a batch goes as soon as it's there; in production a second's wait fills it.
        maxBatchTimeout:
          production || queue === DEAD || queue === "githost-search" ? 1 : 0,
        maxRetries,
        // Search's own dead letters exist only in production (githost-search-dlq).
        deadLetterQueue:
          production && queue === "githost-search"
            ? "githost-search-dlq"
            : dead,
      })),
    },
    // Locally the engine and runner are native processes (ENGINE_URL, RUNNER_URL).
    containers: production
      ? [
          {
            name: "githost-engine",
            className: "Engine",
            binding: "EngineDomain",
            key: "engine",
            dockerfile: "../../crates/engine/Dockerfile",
            buildContext: "../..",
          },
          {
            name: "githost-runner",
            className: "Runner",
            binding: "RunnerDomain",
            key: "runner",
            dockerfile: "../../crates/runner/Dockerfile",
            buildContext: "../..",
          },
        ]
      : [],
    services: [{ binding: "WebService", service: "githost-web" }],
    // Anonymous /api/v3 and /api/graphql callers, per IP (src/auth/authorize.ts): 60 a minute.
    // Anonymous git, per IP, its own, in two buckets so a refusal comes where git prints it
    // (src/auth/client.ts): GitStartLimiter counts conversations begun (each GET info/refs: a clone,
    // fetch or ls-remote), 100 in 10 s, and git prints a refused GET's body; GitLimiter counts the
    // POSTs that follow, 300 in 10 s, three a conversation. git doesn't print a refused POST's
    // body, so an ordinary client meets the first limit first, and the second stops only a client
    // that POSTs without beginning. Past either: 429 and Retry-After, which git's http.maxRetries
    // honors.
    ratelimits: [
      { binding: "AnonLimiter", namespaceId: "1001", limit: 60, period: 60 },
      {
        binding: "GitStartLimiter",
        namespaceId: "1002",
        limit: 100,
        period: 10,
      },
      { binding: "GitLimiter", namespaceId: "1003", limit: 300, period: 10 },
    ],
    secrets: SECRETS,
  };
}

/**
 * CPU time one request may use (`limits.cpuMs`), the Workers Paid maximum; the default is 30 s.
 * Raising it only allows more: a request is billed for the CPU it uses, not for this. What
 * depends on it, a streamed fetch's size (src/packstore.ts MAX_STREAM_BYTES), is checked against
 * it in test/stream-cost.test.ts.
 */
export const WORKER_CPU_MS = 300_000;
