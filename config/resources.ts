// A Worker's resources, as plain data: what its cloudflare.config.ts binds and `pnpm selfhost`
// provisions. Each Worker's apps/<role>/resources.ts returns one of these. A resource is declared
// once, by the Worker that owns it (its writer, or a queue's consumer); another Worker that binds
// it names it in `uses`, so every name lives in one place.
//
// Node loads this module directly, so it holds data and types only.
import type { Mode, Role } from "./workers.ts";

/** A D1 database. Its writers apply its migrations. */
export interface D1Resource {
  readonly binding: string;
  readonly name: string;
  readonly id?: string | undefined;
  /** Its migration files, relative to the declaring Worker's package. */
  readonly migrationsDir: string;
}

export interface R2Resource {
  readonly binding: string;
  readonly name: string;
}

export interface KvResource {
  readonly binding: string;
  readonly name: string;
  readonly id?: string | undefined;
}

/** A queue this Worker consumes, and so declares. */
export interface QueueConsumer {
  readonly queue: string;
  readonly maxBatchSize: number;
  readonly maxBatchTimeout: number;
  readonly maxRetries: number;
  readonly deadLetterQueue?: string | undefined;
}

/** A queue this Worker sends to (declared by its consumer). */
export interface QueueProducer {
  readonly binding: string;
  readonly queue: string;
}

/** A Container application, attached to the Durable Object class `className`. */
export interface ContainerResource {
  /** The Container application's name, per instance. */
  readonly name: string;
  readonly className: string;
  /** The image's key, as the registry repository's. */
  readonly key: string;
  readonly dockerfile: string;
  readonly buildContext: string;
  /** A registry reference by digest; absent, the image is built from `dockerfile`. */
  readonly image?: string | undefined;
}

export interface RateLimitResource {
  readonly binding: string;
  readonly namespaceId: string;
  readonly limit: number;
  readonly period: 10 | 60;
}

/** A resource another Worker declares, bound here under the same binding name. */
export interface Use {
  readonly owner: Role;
  readonly kind: "d1" | "r2" | "kv";
  readonly binding: string;
}

export interface WorkerResources {
  readonly d1: readonly D1Resource[];
  readonly r2: readonly R2Resource[];
  readonly kv: readonly KvResource[];
  readonly queues: {
    readonly producers: readonly QueueProducer[];
    readonly consumers: readonly QueueConsumer[];
  };
  /** Production only: locally the native processes stand in. */
  readonly containers: readonly ContainerResource[];
  readonly ratelimits: readonly RateLimitResource[];
  readonly uses: readonly Use[];
  /** Secret names, each `bindings.secret()` in production; locally a var serve fills in. */
  readonly secrets: readonly string[];
  /**
   * Plain vars with their local values: valid for serve and tests as they are (a local origin, an
   * empty key the code refuses at use). An instance's own values replace them in production.
   */
  readonly vars: Readonly<Record<string, string>>;
}

/** A Worker's resources module: `resources(mode)`. */
export type ResourcesOf = (mode: Mode) => WorkerResources;

/** Nothing: a start for a Worker's resources. */
export const NONE: WorkerResources = {
  d1: [],
  r2: [],
  kv: [],
  queues: { producers: [], consumers: [] },
  containers: [],
  ratelimits: [],
  uses: [],
  secrets: [],
  vars: {},
};

/** One Worker in an instance file, as `pnpm selfhost` resolves it. */
export interface WorkerInstance {
  /** Its deployed name, `<prefix>-<role>`. */
  readonly name: string;
  /** Its resources, resolved: names prefixed, ids set, images pinned. */
  readonly resources: WorkerResources;
  /** Its plain vars in production. */
  readonly vars?: Readonly<Record<string, string>> | undefined;
  /** The hostname it answers on, for a public Worker; absent, it has no route of its own. */
  readonly host?: string | undefined;
}

/** The dead-letter queue every must-not-be-lost queue ends in; repo consumes it. */
export const DEAD = "githost-dead";

/**
 * A queue's consumer: its batch size locally and in production, its retries and dead letters.
 * Locally a batch goes as soon as it's there; in production a second's wait fills it.
 */
export function consumer(
  mode: Mode,
  queue: string,
  local: number,
  production: number,
  maxRetries: number,
  deadLetterQueue: string | undefined,
): QueueConsumer {
  const p = mode === "production";
  return {
    queue,
    maxBatchSize: p ? production : local,
    maxBatchTimeout: p ? 1 : 0,
    maxRetries,
    deadLetterQueue,
  };
}

/**
 * Anonymous callers per IP (an IPv6 client is its /64): GitHub's anonymous limit, counted where
 * the request is served (web's page views, git's anonymous fetches, api's and mcp's calls). One
 * namespace, so every Worker's count is the same count.
 */
export const ANON_LIMITER: RateLimitResource = {
  binding: "AnonLimiter",
  namespaceId: "1001",
  limit: 60,
  period: 60,
};

/**
 * Each presented credential, shed in front of the Durable Objects (program
 * rate-limit-binding.md): far above any rate GitHub's limits allow, so only a runaway loop meets
 * it. Shed once per request, by the public Worker it arrives at (the router for githost.ai's host,
 * api and mcp on theirs), never again behind it, or a request would count twice.
 *
 * It keys the credential as presented, before anyone verifies it, so a client sending a fresh
 * random credential each time gets a fresh bucket each time and is never shed here. So the
 * fronts (web, git, api, mcp) also charge every request whose credential hasn't verified to
 * AnonLimiter, by IP: only a credential that verifies earns its own bucket, and one auth refuses
 * is charged to its IP. Each front's shed tests include the random-credential case.
 */
export const CREDENTIAL_LIMITER: RateLimitResource = {
  binding: "CredentialLimiter",
  namespaceId: "1002",
  limit: 50,
  period: 10,
};

/**
 * The claims every Worker verifies with (program design/secrets.md): public keys only, as vars.
 * Locally serve generates each issuer's pair at start and fills these in.
 */
export const VERIFY_VARS: Readonly<Record<string, string>> = {
  PRINCIPAL_PUBLIC_KEYS: "",
  SERVICE_PUBLIC_KEYS: "",
};
