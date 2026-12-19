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
  /**
   * One bucket for the whole Cloudflare account, which outlives any instance in it: the backups'.
   * A deploy names it as it is (no instance prefix) and makes it if it's missing, and removing an
   * instance never empties or deletes it, since a backup is the way back from exactly that.
   */
  readonly account?: true | undefined;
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
  /**
   * The most subrequests one message makes, from the consumer's route table: a batch is one
   * invocation, so check:workers holds maxBatchSize × this within the Worker's `subrequests`.
   */
  readonly subrequestsPerMessage: number;
  readonly maxBatchTimeout: number;
  readonly maxRetries: number;
  readonly deadLetterQueue?: string | undefined;
}

/** A queue this Worker sends to (declared by its consumer). */
export interface QueueProducer {
  readonly binding: string;
  readonly queue: string;
}

/**
 * One image of a Container application, attached to the Durable Object class `className`. A class whose
 * object chooses among images at each start (the durable_object scheduling policy's named images) is
 * listed once per image, under the same `name`.
 */
export interface ContainerResource {
  /** The Container application's name, per instance. */
  readonly name: string;
  readonly className: string;
  /** The image's key, as the registry repository's. */
  readonly key: string;
  readonly dockerfile: string;
  /** The Dockerfile's stage to build; absent, its last. */
  readonly target?: string | undefined;
  readonly buildContext: string;
  /** A registry reference by digest; absent, the image is built from `dockerfile`. */
  readonly image?: string | undefined;
  /**
   * Its Container's stdout and stderr go to Workers Logs. Only for an image whose output never holds
   * a secret: the engine's does not (lines of repository names, counts and timings), while an
   * agent's session or a CI job prints whatever it runs.
   */
  readonly logs?: true | undefined;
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

/** Secrets set together or not at all: a provider's client id and secret. */
export interface SecretSet {
  /** What turns on when the set is complete ("github"). */
  readonly name: string;
  readonly secrets: readonly string[];
}

/** Of `sets`, at least one complete, and none half-set. */
export interface SecretChoice {
  /** What needs one ("sign-in"), for the refusal's words. */
  readonly purpose: string;
  readonly sets: readonly SecretSet[];
}

/**
 * Why `present` (the secrets an instance sets) won't do for a Worker: a required one missing, a set
 * half-set, or a choice with no set complete. Empty when it will.
 */
export function secretProblems(
  r: WorkerResources,
  present: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  for (const s of r.required) if (!present.has(s)) out.push(`${s} is required`);
  for (const c of r.choices) {
    let complete = 0;
    for (const set of c.sets) {
      const have = set.secrets.filter((s) => present.has(s));
      if (have.length === set.secrets.length) complete++;
      else if (have.length > 0)
        out.push(
          `${c.purpose}: ${set.name} is half set (${have.join(", ")} without ${set.secrets
            .filter((s) => !present.has(s))
            .join(", ")})`,
        );
    }
    if (complete === 0)
      out.push(
        `${c.purpose} needs one of: ${c.sets.map((set) => `${set.name} (${set.secrets.join(", ")})`).join("; ")}`,
      );
  }
  return out;
}

/** A cron schedule a Worker's scheduled() handler runs on, and what it does then. */
export interface CronResource {
  /** Cron syntax, in UTC (Cloudflare's cron triggers). */
  readonly schedule: string;
  readonly summary: string;
  /**
   * The most subrequests one run makes. A scheduled invocation counts against the same limit as a
   * request, so check.ts holds it within the Worker's `subrequests`.
   */
  readonly subrequests: number;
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
   * The secrets a deploy can't go without: selfhost refuses an instance missing one. Each is also
   * in `secrets`.
   */
  readonly required: readonly string[];
  /**
   * Secrets that come in sets, of which a deploy needs at least one complete and none half-set:
   * sign-in's providers, each a client id and secret, on when its pair is set. selfhost refuses an
   * instance that breaks one (secretProblems). Each name is also in `secrets`.
   */
  readonly choices: readonly SecretChoice[];
  /**
   * The most subrequests one invocation makes: its worst route, consumer batch, alarm or cron, from
   * the Worker's own route table. Its `limits.subrequests` is this plus a margin (subrequestLimit),
   * so an invocation that would make more is refused in production rather than billed. Every
   * Worker declares one: none is left on the platform's default (check:workers).
   */
  readonly subrequests: number;
  /**
   * CPU one invocation may use (`limits.cpuMs`): STREAM_CPU_MS on a Worker a streamed fetch passes
   * through in JS, whose CPU grows with the bytes it carries. Absent: the platform's default, 30 s.
   */
  readonly cpuMs?: number | undefined;
  /**
   * The schedules its scheduled() handler runs on (Cloudflare cron triggers). Absent: none. Locally
   * nothing fires them; tests call the handler, and serve can through Miniflare's scheduled route.
   */
  readonly crons?: readonly CronResource[] | undefined;
  /**
   * Plain vars with their local values: valid for serve and tests as they are (a local origin, an
   * empty key the code refuses at use). An instance's own values replace them in production.
   */
  readonly vars: Readonly<Record<string, string>>;
}

/** A Worker's resources module: `resources(mode)`. */
export type ResourcesOf = (mode: Mode) => WorkerResources;

/**
 * A Worker's production `limits.subrequests`: its declared bound plus a margin (program
 * system-design.md, "Depth and subrequests, by construction"). The bound is what its route table
 * says its worst invocation makes, and the serve's count holds every route to its own bound; the
 * margin is room for what a bound can't see (a runtime that starts counting a call it didn't), not
 * for a route that outgrows its bound. A quarter, and at least 2.
 */
export function subrequestLimit(bound: number): number {
  return bound + Math.max(2, Math.ceil(bound / 4));
}

/**
 * CPU one invocation of a Worker on a streamed fetch's path may use: the Workers Paid maximum,
 * where the default is 30 s. A stream is one invocation of each Worker it passes, and its CPU grows
 * with its bytes; the most bytes one carries (apps/engine/src/engine.ts MAX_STREAM_BYTES) is held
 * within this (apps/engine/test/stream-cost.test.ts). Raising it only allows more: an invocation is
 * billed for the CPU it uses, not for this.
 */
export const STREAM_CPU_MS = 300_000;

/** No resources, to spread under a Worker's own: every Worker still declares its `subrequests`. */
export const NONE: Omit<WorkerResources, "subrequests"> = {
  d1: [],
  r2: [],
  kv: [],
  queues: { producers: [], consumers: [] },
  containers: [],
  ratelimits: [],
  uses: [],
  secrets: [],
  required: [],
  choices: [],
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
  subrequestsPerMessage: number,
): QueueConsumer {
  const p = mode === "production";
  return {
    queue,
    maxBatchSize: p ? production : local,
    subrequestsPerMessage,
    maxBatchTimeout: p ? 1 : 0,
    maxRetries,
    deadLetterQueue,
  };
}

/**
 * A rate limiter's namespace: a fixed one locally, where Miniflare emulates it, and in production
 * none here. Namespace ids are per account, so an instance's come from its own config, chosen by
 * selfhost for each instance (two instances in one account mustn't share counters); a production
 * build without them is refused (config/worker-config.ts).
 */
function localNamespace(mode: Mode, local: string): string {
  return mode === "local" ? local : "";
}

/**
 * The local origin: the one serve's, which the dev OAuth clients are registered for. Every
 * Worker's local PUBLIC_ORIGIN is this; an instance sets its own.
 */
export const LOCAL_ORIGIN = "http://localhost:7800";

/**
 * Anonymous callers per IP (an IPv6 client is its /64): GitHub's anonymous limit, counted where
 * the request is served (web's page views, git's anonymous fetches, api's and mcp's calls). One
 * namespace, so every Worker's count is the same count.
 */
export function anonLimiter(mode: Mode): RateLimitResource {
  return {
    binding: "AnonLimiter",
    namespaceId: localNamespace(mode, "1001"),
    limit: 60,
    period: 60,
  };
}

/**
 * Credentials checked per IP (an IPv6 client is its /64), apart from AnonLimiter: a request whose
 * credential no isolate has a seal for yet goes to auth's verify, charged here first (@githost/lib/shed
 * chargeVerify), so random credentials are still shed per address. It was AnonLimiter's 60 a minute, and
 * forty agents of one owner starting together behind one address (a box, a CI runner, a NAT) were refused
 * from the first minute (sh-sysdog's break-it): each fresh agent misses once in every isolate it reaches.
 * 1,000 a minute fits a fleet, and a flood of random credentials from one address still costs auth no
 * more than 1,000 of its cheapest refusals a minute. Shared by api, git and mcp, so a credential checked
 * by one counts for all.
 */
export function verifyLimiter(mode: Mode): RateLimitResource {
  return {
    binding: "VerifyLimiter",
    namespaceId: localNamespace(mode, "1006"),
    limit: 1_000,
    period: 60,
  };
}

/**
 * A stranger's raw files per IP (an IPv6 client is its /64), apart from AnonLimiter: the images a
 * README or a Markdown file embeds load through `raw`, about ten on a well-illustrated page, so
 * charging them as page views turned a stranger away after five or six pages. GitHub serves them
 * from a host of its own with its own limits. 600 a minute, ten for each page view AnonLimiter
 * allows; spending it never spends the address's page views or API calls, nor the reverse.
 */
export function rawLimiter(mode: Mode): RateLimitResource {
  return {
    binding: "RawLimiter",
    namespaceId: localNamespace(mode, "1005"),
    limit: 600,
    period: 60,
  };
}

/**
 * A stranger's page views per IP (an IPv6 client is its /64), apart from AnonLimiter: a repository's
 * pages, profiles, Projects and the sign-in pages, read signed out. Phones on a carrier's network, an
 * office or a classroom put many readers behind one address, and at AnonLimiter's 60 a minute a dozen
 * of them reading a public Agents tab together were turned away. Most of these pages are kept at the
 * edge and cost the repository nothing. 600 a minute; spending it never spends the address's API calls,
 * raw files or Agents-page reads, nor the reverse. Signed in, a reader has a limit of their own.
 */
export function pageLimiter(mode: Mode): RateLimitResource {
  return {
    binding: "PageLimiter",
    namespaceId: localNamespace(mode, "1008"),
    limit: 600,
    period: 60,
  };
}

/**
 * Signed-out reads of a public repository's Agents page per IP (an IPv6 client is its /64), apart from
 * AnonLimiter: an open page asks every 10 seconds, so one visitor makes 6 a minute and 50 people behind
 * one address 300; twice that leaves room for opening it and paging. Everyone gets one shared answer,
 * kept for 5 seconds, so the number of people watching costs the repository nothing.
 */
export function nowLimiter(mode: Mode): RateLimitResource {
  return {
    binding: "NowLimiter",
    namespaceId: localNamespace(mode, "1007"),
    // shed.ts NOW_LIMIT, which a refusal's headers state.
    limit: 600,
    period: 60,
  };
}

/**
 * Anonymous git's POSTs per IP (an IPv6 client is its /64), apart from AnonLimiter: git clones and
 * fetches come in bursts (a clone is about 3 requests; ls-remote 2), and offices, CI fleets and
 * NATs put many people behind one address, so 900 in 10 s, three for each conversation
 * gitStartLimiter admits; spending it never spends the address's API calls or page views, nor the
 * reverse. git doesn't print a refused POST's body, so this limit is the looser one, met only by a
 * client that POSTs without beginning a conversation. Past it, git gets 429 with Retry-After
 * (apps/git src/serve.ts).
 */
export function gitLimiter(mode: Mode): RateLimitResource {
  return {
    binding: "GitLimiter",
    namespaceId: localNamespace(mode, "1003"),
    // shed.ts GIT_LIMIT, which git's refusal states.
    limit: 900,
    period: 10,
  };
}

/**
 * Anonymous git's conversations begun per IP: each GET info/refs of a clone, fetch or ls-remote,
 * 300 in 10 s. Sized for a NAT of real people (an office, a CI fleet's jobs starting together),
 * still a cap on a stranger's bulk reads. A push's anonymous probe isn't charged (it only earns
 * the 401 that makes git send its credential), and a client that sends its credential up front is
 * charged to its account instead (docs/start/agent.md). git prints a refused GET's body
 * ("remote: …") and not a refused POST's, so the tighter limit is here, where a person reads why;
 * git's http.maxRetries (git 2.54, off by default) honors its Retry-After.
 */
export function gitStartLimiter(mode: Mode): RateLimitResource {
  return {
    binding: "GitStartLimiter",
    namespaceId: localNamespace(mode, "1004"),
    // shed.ts GIT_STARTS, which git's refusal states.
    limit: 300,
    period: 10,
  };
}

/**
 * Each presented credential, shed in front of the Durable Objects (program
 * rate-limit-binding.md): far above any rate GitHub's limits allow, so only a runaway loop meets
 * it. GitHub lets a token burst to its secondary limits, 900 REST points and 2,000 GraphQL points a
 * minute (about 480 in 10 s together), and gh driven back to back does burst: 500 in 10 s stays
 * above that, where 50 shed the real gh suite (tests/gh --system) mid-run. Shed once per request, by the public Worker it arrives at (the router for githost.ai's host,
 * api and mcp on theirs), never again behind it, or a request would count twice.
 *
 * It keys the credential as presented, before anyone verifies it, so a client sending a fresh
 * random credential each time gets a fresh bucket each time and is never shed here. So the
 * fronts (web, git, api, mcp) also charge every request whose credential hasn't verified to
 * AnonLimiter, by IP: only a credential that verifies earns its own bucket, and one auth refuses
 * is charged to its IP. Each front's shed tests include the random-credential case.
 */
export function credentialLimiter(mode: Mode): RateLimitResource {
  return {
    binding: "CredentialLimiter",
    namespaceId: localNamespace(mode, "1002"),
    limit: 500,
    period: 10,
  };
}

/**
 * The claims every Worker verifies with (program design/secrets.md): public keys only, as vars.
 * Locally serve generates each issuer's pair at start and fills these in.
 */
export const VERIFY_VARS: Readonly<Record<string, string>> = {
  PRINCIPAL_PUBLIC_KEYS: "",
  SERVICE_PUBLIC_KEYS: "",
};
