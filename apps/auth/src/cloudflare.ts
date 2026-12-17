// The auth Worker's environment, named so it can't collide with another Worker's (backend-domain,
// "Worker entrypoint files"). Its bindings are config/workers.ts's auth entry (it defines
// AccountDomain and binds repo's Domains) and resources.ts (D1, R2, queues, limiters, secrets and
// vars): binding names PascalCase for DOs, services, queues and limiters, lowercase for D1 and R2,
// SCREAMING_SNAKE for secrets and vars.
import type {
  D1Database,
  DurableObjectNamespace,
  R2Bucket,
  RateLimit,
} from "@cloudflare/workers-types";

interface AuthEnv {
  /** The Domain this Worker defines. */
  readonly AccountDomain: DurableObjectNamespace;
  /** repo's Domains (auth → repo): an account's Tenant and Inbox, the agents' RunnerQueue. */
  readonly RepoDomain: DurableObjectNamespace;
  readonly TenantDomain: DurableObjectNamespace;
  readonly InboxDomain: DurableObjectNamespace;
  readonly RunnerQueueDomain: DurableObjectNamespace;
  /** D1: sign-in's identities, settings and invites (auth's own), and the directory (accounts' writer). */
  readonly signin: D1Database;
  readonly directory: D1Database;
  /** R2: agents' session transcripts. */
  readonly transcripts: R2Bucket;
  /** Shedding on auth's public paths: by IP before anything is verified, and by credential. */
  readonly AnonLimiter: RateLimit;
  readonly CredentialLimiter: RateLimit;

  /** The principal signing ring (auth only): `[{kid, privateJwk}]`, newest first. */
  readonly PRINCIPAL_KEYS: string;
  /** auth's service signing ring. */
  readonly SERVICE_KEYS: string;
  /** Seals auth's own short-lived state (sign-in flows, OAuth codes' forms). */
  readonly AUTH_SEAL_KEYS: string;
  /** auth's principal public keys, `{kid: jwk}`, and every issuer's service ones, `{role: {kid: jwk}}`. */
  readonly PRINCIPAL_PUBLIC_KEYS: string;
  readonly SERVICE_PUBLIC_KEYS: string;
  /**
   * What a Claude key is sealed to as it's given, `{kid: jwk}`: the engine holds the private half, and
   * auth can't open what it keeps. "": this instance keeps none, so it runs no agents itself.
   */
  readonly CLAUDE_PUBLIC_KEYS: string;
  /**
   * "on", the default: this instance runs agents in its own containers, on a key given here or the
   * operator's token. Anything else runs none, whatever keys it has, for an operator who'd rather
   * not (Claude.containersOn).
   */
  readonly AGENT_CONTAINERS: string;
  /**
   * Claude's API, where a key is checked as it's given (claude-ops.ts): Anthropic's, or a stand-in's
   * on a test instance, which is sent only made-up keys. The engine's CLAUDE_API, the same.
   */
  readonly CLAUDE_API: string;
  /** The account whose agents run on the engine's CLAUDE_TOKEN (claude.ts runsOnToken), or "". */
  readonly CLAUDE_TOKEN_ACCOUNT: string;
  /** The account whose opted-in agents may hold the owner's sign-in, the engine's CLAUDE_LOGIN (claude-login-ops.ts), or "". */
  readonly CLAUDE_LOGIN_ACCOUNT: string;
  /**
   * The person whose claude.ai login CLAUDE_LOGIN is (an account id), or "": the one who may turn an agent's Remote
   * Control on, and whose setting the store checks on every call (claude-login-ops.ts). Unset, nobody may.
   */
  /** Sign-in providers, each on when both of its pair are set (providers.ts). */
  readonly GITHUB_CLIENT_ID?: string | undefined;
  readonly GITHUB_CLIENT_SECRET?: string | undefined;
  readonly GOOGLE_CLIENT_ID?: string | undefined;
  readonly GOOGLE_CLIENT_SECRET?: string | undefined;
  readonly OIDC_CLIENT_ID?: string | undefined;
  readonly OIDC_CLIENT_SECRET?: string | undefined;
  /** The one-time code that claims the instance's first administrator. */
  readonly ADMIN_CLAIM?: string | undefined;
  readonly STRIPE_SECRET_KEY?: string | undefined;
  readonly STRIPE_WEBHOOK_SECRET?: string | undefined;
  /** Stripe's API origin; "" is https://api.stripe.com (a stand-in's in tests). */
  readonly STRIPE_API_BASE: string;
  /** A customer portal configuration (bpc_…); "" is the Stripe account's default. */
  readonly STRIPE_PORTAL_CONFIGURATION: string;
  /** The operator's plans, JSON (plan/plan-config.ts); "" is off: nothing is limited. */
  readonly PLANS: string;
  /** The instance's public origin. */
  readonly PUBLIC_ORIGIN: string;
  /** mcp's origin: a connector token is for exactly `<MCP_ORIGIN>/mcp` (config/worker-config.ts). */
  readonly MCP_ORIGIN: string;
  /** GitHub Enterprise Server's (or the local mock's) origins; "" is github.com. */
  readonly AUTH_GITHUB_URL: string;
  readonly AUTH_GITHUB_API_URL: string;
  /** A generic OIDC provider's issuer and the name its button says; "" is unset. */
  readonly AUTH_OIDC_ISSUER: string;
  readonly AUTH_OIDC_NAME: string;
}

export type { AuthEnv as Env };
