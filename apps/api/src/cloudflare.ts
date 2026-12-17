// The api Worker's environment, named so it can't collide with another Worker's (backend-domain,
// "Worker entrypoint files"). Its bindings are config/workers.ts's edges for api (auth with
// AccountDomain, repo with its four Domains, engine's service, web) and apps/api/resources.ts: the directory and facts
// D1 read bindings, the two limiters, its secrets and vars. The binding check builds the config from
// the same two sources.
import type {
  D1Database,
  DurableObjectNamespace,
  Fetcher,
  RateLimit,
} from "@cloudflare/workers-types";
import type { D1Like } from "@githost/directory/read";
import type { VersionMetadata } from "@githost/lib/code-version";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type { DomainStreamStub } from "@githost/lib/domain-fetch-stream";
import type { StreamAccess } from "@githost/repo/refs-client";

interface ApiEnv {
  /** auth (api → auth): `/service/*` (verify, acceptance agents, sign-in links), and its Accounts. */
  readonly AuthService: Fetcher;
  readonly AccountDomain: DurableObjectNamespace;
  /** repo (api → repo): its service scope (`POST /repos`) and its Domains. */
  readonly RepoService: Fetcher;
  readonly RepoDomain: DurableObjectNamespace;
  readonly TenantDomain: DurableObjectNamespace;
  readonly InboxDomain: DurableObjectNamespace;
  readonly RunnerQueueDomain: DurableObjectNamespace;
  readonly KeysDomain: DurableObjectNamespace;
  /** A Project, GitHub's (repo's src/projects): REST and GraphQL call it on the caller's seal. */
  readonly ProjectDomain: DurableObjectNamespace;
  /** engine (api → engine): the scheduled backup's state and start, for a site administrator. */
  readonly EngineService: Fetcher;
  /** D1, read only: names and listings (repo writes them). */
  readonly directory: D1Database;
  readonly facts: D1Database;
  /** Callers per IP address (an IPv6 one by its /64): every request whose credential hasn't verified. */
  readonly AnonLimiter: RateLimit;
  /** Each verified credential, by its hash. */
  readonly CredentialLimiter: RateLimit;
  /** Credentials checked per IP address: a request whose credential no isolate has a seal for (config/resources.ts verifyLimiter). */
  readonly VerifyLimiter: RateLimit;

  /** api's own Ed25519 ring (secrets.md): the service claims it signs. */
  readonly SERVICE_KEYS: string;
  /** The acceptance interface's administrator token; unset or empty, the interface isn't served. */
  readonly ACCEPTANCE_TOKEN: string;
  /** The image proxy's MAC key, for what api renders (nothing yet). */
  readonly IMAGE_PROXY_KEYS: string;
  /** auth's principal public keys. */
  readonly PRINCIPAL_PUBLIC_KEYS: string;
  /** Every issuer's service public keys: `{ issuer: { kid: jwk } }`. */
  readonly SERVICE_PUBLIC_KEYS: string;
  /** The instance's public origin (the apex): where clone URLs point. */
  readonly PUBLIC_ORIGIN: string;
  /** mcp's origin: MCP is served at `<MCP_ORIGIN>/mcp` (config/worker-config.ts). */
  readonly MCP_ORIGIN: string;
  /** Web Push's VAPID public key, for a browser's subscription (GET /user/push); "" when push is off. */
  readonly VAPID_PUBLIC_KEY: string;
  /**
   * `owner/name`: the repository this instance's deploys are recorded in, as deployments to the
   * environment named for its host (GET /api/admin/instance's `deploy`); "" for none.
   */
  readonly DEPLOYMENTS_REPO: string;
}

/** A rate-limit binding, as far as the shed uses it. */
interface ApiLimiter {
  limit(options: {
    readonly key: string;
  }): Promise<{ readonly success: boolean }>;
}

/**
 * What the service scope uses of the Env, typed structurally (lib.md: clients are typed
 * structurally): the Worker's own bindings satisfy it, and so do the tests' fakes of auth and repo,
 * which can't be a DurableObjectNamespace or a Fetcher.
 */
interface ApiBindings {
  readonly AuthService: DomainStub;
  /** A real Response from its stubs: a transcript append goes on as bytes (runner-protocol.ts). */
  readonly AccountDomain: { getByName(name: string): DomainStreamStub };
  /** A real Response from it: the code reads go through fetchDomainStream (SurfaceAccess). */
  readonly RepoService: DomainStreamStub;
  readonly InboxDomain: { getByName(name: string): DomainStub };
  /** A real Response from its stubs: the acceptance log's body is piped through (StreamAccess). */
  readonly RepoDomain: StreamAccess["RepoDomain"];
  readonly TenantDomain: { getByName(name: string): DomainStub };
  /**
   * The runner protocol's queues (runner/runner-protocol.ts): a real Response from its stubs, whose
   * `webSocket` is the queue's channel a waiting take listens on.
   */
  readonly RunnerQueueDomain: { getByName(name: string): DomainStreamStub };
  /** A repository's keys, for the engine's question on each use (runner/key-ops.ts). */
  readonly KeysDomain: { getByName(name: string): DomainStub };
  /** A Project (projects-ops.ts). */
  readonly ProjectDomain: { getByName(name: string): DomainStub };
  /** The engine's service: the scheduled backup (admin/admin-backup.ts). */
  readonly EngineService: DomainStub;
  /** The directory's D1, read only (a D1Database satisfies D1Like). */
  readonly directory: D1Like;
  readonly AnonLimiter: ApiLimiter;
  readonly CredentialLimiter: ApiLimiter;
  readonly VerifyLimiter: ApiLimiter;
  readonly SERVICE_KEYS: string;
  /** Optional in the type: an instance without the acceptance interface doesn't set it. */
  readonly ACCEPTANCE_TOKEN?: string | undefined;
  readonly PRINCIPAL_PUBLIC_KEYS: string;
  /** This version's metadata: its tag is the commit /api/instance answers as `version`. */
  readonly VERSION?: VersionMetadata | undefined;
  /** The commit a deploy uploaded from, as a plain variable a secret's change keeps when the version loses its tag (lib's code-version.ts). */
  readonly GITHOST_COMMIT?: string | undefined;
  readonly SERVICE_PUBLIC_KEYS: string;
  readonly PUBLIC_ORIGIN: string;
  readonly MCP_ORIGIN: string;
  readonly VAPID_PUBLIC_KEY: string;
  /** The deployments' repository (ApiEnv's); optional in the type, "" or absent being none. */
  readonly DEPLOYMENTS_REPO?: string | undefined;
}

export type { ApiEnv as Env, ApiBindings as Bindings, ApiLimiter as Limiter };
