// The mcp Worker's environment, named so it can't collide with another Worker's (backend-domain,
// "Worker entrypoint files"). Its bindings are config/workers.ts's edges for mcp (auth with
// AccountDomain, repo with its four Domains, web) and apps/mcp/resources.ts: the directory and facts
// D1 read bindings, the two limiters, its secrets and vars. The binding check builds the config from
// the same two sources.
import type {
  D1Database,
  DurableObjectNamespace,
  Fetcher,
  RateLimit,
} from "@cloudflare/workers-types";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type { D1Like } from "@githost/directory/read";
import type { DomainStreamStub } from "@githost/lib/domain-fetch-stream";
import type { DomainAccess as InboxAccess } from "@githost/repo/inbox";

interface McpEnv {
  /** The Domain this Worker defines: one object per MCP session. */
  readonly SessionDomain: DurableObjectNamespace;
  /** auth (mcp → auth): `/service/credentials/verify`, and its Account Domain's routes. */
  readonly AuthService: Fetcher;
  readonly AccountDomain: DurableObjectNamespace;
  /** repo (mcp → repo): its service scope (the merged reads) and its Domains. */
  readonly RepoService: Fetcher;
  readonly RepoDomain: DurableObjectNamespace;
  readonly TenantDomain: DurableObjectNamespace;
  readonly InboxDomain: DurableObjectNamespace;
  readonly RunnerQueueDomain: DurableObjectNamespace;
  /** A database Project's object (projects-tools.ts). */
  readonly ProjectDomain: DurableObjectNamespace;
  /** D1, read only: names and listings (repo writes them). */
  readonly directory: D1Database;
  readonly facts: D1Database;
  /** Callers per IP address (an IPv6 one by its /64): every request whose credential hasn't verified. */
  readonly AnonLimiter: RateLimit;
  /** Each verified credential, by its hash. */
  readonly CredentialLimiter: RateLimit;
  /** Credentials checked per IP address: a request whose credential no isolate has a seal for (config/resources.ts verifyLimiter). */
  readonly VerifyLimiter: RateLimit;

  /** mcp's own Ed25519 ring (secrets.md): the service claims it signs. */
  readonly SERVICE_KEYS: string;
  /** The image proxy's MAC key, for when a tool renders HTML (none does yet). */
  readonly IMAGE_PROXY_KEYS: string;
  /** auth's principal public keys. */
  readonly PRINCIPAL_PUBLIC_KEYS: string;
  /** Every issuer's service public keys: `{ issuer: { kid: jwk } }`. */
  readonly SERVICE_PUBLIC_KEYS: string;
  /**
   * The instance's public origin (the apex): where people's pages are, the authorization server
   * (auth's OAuth paths are on the apex) and the noreply host of commit emails.
   */
  readonly PUBLIC_ORIGIN: string;
  /** mcp's own origin: the protected resource is `<MCP_ORIGIN>/mcp`, and the Host checks hold to it. */
  readonly MCP_ORIGIN: string;
  /** This upload's metadata: its tag is the commit the instance was deployed from (whoami). */
  readonly VERSION?:
    | { readonly tag: string; readonly timestamp: string }
    | undefined;
}

/** A rate-limit binding, as far as the shed uses it. */
interface McpLimiter {
  limit(options: {
    readonly key: string;
  }): Promise<{ readonly success: boolean }>;
}

/**
 * What the service scope uses of the Env, typed structurally (lib.md: clients are typed
 * structurally): the Worker's own bindings satisfy it, and so do the tests' fakes of auth and repo,
 * which can't be a DurableObjectNamespace or a Fetcher.
 */
interface McpBindings {
  readonly SessionDomain: { getByName(name: string): DomainStub };
  /** auth's clients take the server-side stub (a transcript part's body is bytes). */
  readonly AuthService: DomainStreamStub;
  readonly AccountDomain: { getByName(name: string): DomainStub };
  readonly RepoDomain: { getByName(name: string): DomainStub };
  readonly TenantDomain: { getByName(name: string): DomainStub };
  readonly InboxDomain: InboxAccess["InboxDomain"];
  readonly ProjectDomain: { getByName(name: string): DomainStub };
  /** repo's service: the merged reads and the code surface (whose answers stream). */
  readonly RepoService: DomainStreamStub;
  /** The directory's D1, read only (a D1Database satisfies D1Like). */
  readonly directory: D1Like;
  readonly AnonLimiter: McpLimiter;
  readonly CredentialLimiter: McpLimiter;
  readonly VerifyLimiter: McpLimiter;
  readonly SERVICE_KEYS: string;
  readonly PRINCIPAL_PUBLIC_KEYS: string;
  readonly SERVICE_PUBLIC_KEYS: string;
  readonly PUBLIC_ORIGIN: string;
  readonly MCP_ORIGIN: string;
  /** Unset where no deploy bound it (tests, a local serve). */
  readonly VERSION?:
    | { readonly tag: string; readonly timestamp: string }
    | undefined;
}

export type { McpEnv as Env, McpBindings as Bindings, McpLimiter as Limiter };
