import type {
  D1Database,
  DurableObjectNamespace,
  Fetcher,
  Queue,
  R2Bucket,
  RateLimit,
  WorkerLoader,
} from "@cloudflare/workers-types";
import type { Repo } from "./repo";

export { CURRENT_EPOCH } from "./epoch";
import type { Account } from "./accounts/account";
import type { Inbox } from "./events/inbox";
import type { Tenant } from "./tenant";
import type { NotifyMessage, QueueBody } from "./events/emit";
import type { Engine } from "./container";
import type { Runner } from "./ci/runner";
import type { RunnerQueue } from "./runners/runner-queue";

export interface Env {
  REPO: DurableObjectNamespace<Repo>;
  ACCOUNT: DurableObjectNamespace<Account>;
  packs: R2Bucket;
  /** One per tenant, a root project (src/tenant.ts): its index and its people's views, by `t<accountId>`. */
  TENANT: DurableObjectNamespace<Tenant>;
  /** Per-account notification inboxes (src/events/inbox.ts), filled by `notify-deliver`. */
  INBOX: DurableObjectNamespace<Inbox>;
  /** One per registered runner, by `idFromName(runner id)`: its jobs and sessions (src/runners). */
  RUNNER_QUEUE: DurableObjectNamespace<RunnerQueue>;
  /** The directory (program projects/platform/notebooks/registry-design.md; src/directory/): accounts, repositories, sign-in. */
  accounts: D1Database;
  /** Queues (MODEL.md §5, src/events/queue.ts). Repo DOs produce to EVENTS; the router to the rest. */
  EVENTS: Queue<QueueBody>;
  INDEX_QUEUE: Queue<QueueBody>;
  CI_QUEUE: Queue<QueueBody>;
  COLLAB_QUEUE: Queue<QueueBody>;
  /** register.ts's `pushed` reactions (pushhooks/consumer.ts). */
  PUSHED_QUEUE: Queue<QueueBody>;
  NOTIFY_QUEUE: Queue<NotifyMessage>;
  NotifyDeliverQueue: Queue<unknown>;
  /** An agent has a delivery waiting and isn't taking (events/wake.ts); the runner consumes it. */
  WakeQueue: Queue<unknown>;
  HOOKS_QUEUE: Queue<QueueBody>;
  HookDeliveriesQueue: Queue<unknown>;
  /** Webhook retry delays in seconds, comma-separated (default 60,300,1800,7200,21600). */
  HOOK_BACKOFF?: string;
  /** `allow`: the image proxy may fetch from loopback and private addresses (imageproxy.ts; tests' fixture servers). Off by default. */
  IMAGE_PROXY_PRIVATE_TARGETS?: string;
  /** `1`: the connector's client documents and redirects may be loopback http (tests only; oauth/oauth.ts). Off by default. */
  OAUTH_CIMD_ALLOW_LOOPBACK?: string;
  /** At most this many dispatches of one repository in flight at once (default 20; 0: no limit). docs/using/ci.md. */
  CI_MAX_INFLIGHT_DISPATCHES?: string;
  /**
   * Web Push (src/push/, docs/selfhost/push.md): the VAPID key pair, a secret, as JSON
   * `{"publicKey","privateKey"}` (base64url; `node scripts/vapid-keys.ts` makes one), and the
   * operator's contact (`mailto:` or `https:`). Unset, devices can't subscribe and nothing is pushed.
   */
  VAPID_KEYS?: string;
  VAPID_SUBJECT?: string;
  /** Origins a push subscription may name besides the browser vendors' push services, comma-separated (tests and local serve: the push stand-in). */
  PUSH_ORIGINS?: string;
  /** Bearer token for /acceptance/* (administrator). Unset, those three routes answer 404. */
  ACCEPTANCE_TOKEN?: string;
  /** `pnpm selfhost`'s token for /-/setup/* only, new on every run (src/setup/migrate.ts). */
  SETUP_TOKEN?: string;
  /** Shared secret between the gateway and the engine. */
  INTERNAL_SECRET?: string;
  /** Where the engine listens locally (a native process). Unused when EngineDomain is bound. */
  ENGINE_URL: string;
  /**
   * Push hooks (src/pushhooks/): runs a repository's .githost/register.ts in a Dynamic Worker, no
   * network, no bindings. Every instance binds it (cloudflare.config.ts): hooks have no off switch.
   */
  HookLoader: WorkerLoader;
  /** Production: the engine as a Container, one instance per repository (src/container.ts). */
  EngineDomain?: DurableObjectNamespace<Engine>;
  /** Identifies this serve run, so its readiness probe can't be answered by another process. */
  RUN_ID?: string;
  /** Origin clients reach the host at (repo URLs are built from it); default: the request's. */
  PUBLIC_ORIGIN?: string;
  /** The repack merge cap R_max in bytes (src/packstore.ts repackMax; default 4 GiB). The engine reads the same value. */
  REPACK_MAX_BYTES?: string;
  /** The orphan sweep's age in ms (src/repo.ts orphanPage; default a day): tests shorten it. */
  ORPHAN_AGE_MS?: string | undefined;
  /** "enforce": fail a request past the subrequest budget (src/budget.ts); otherwise only count. */
  SUBREQUEST_BUDGET?: string;
  /** "1": local demo seeding may set the clock (src/devclock.ts). Never set in production. */
  DEV_CLOCK?: string;
  /** "0": notifications fire as soon as they arrive, without settling (events/slots.ts); tests and local suites only. */
  NOTIFY_SETTLE?: string;
  /** "1": queue invocations log their subrequests for test:api's audit (tests/api/audit.ts). */
  AUDIT?: string;
  /** CI: where the runner listens locally (a native process, scripts/serve.ts). Unused when RUNNER is bound. */
  RUNNER_URL?: string;
  /** CI, production: the runner as a Container, one instance per dispatch (src/ci/runner.ts). */
  RunnerDomain?: DurableObjectNamespace<Runner>;
  /** Secret: keys that sign jobs' GITHUB_TOKENs, JSON [{kid, key (base64, ≥ 32 bytes)}]; the first signs (src/auth/jobtoken.ts). */
  JOB_TOKEN_KEYS?: string;
  /** Secret: keys CI secrets are stored under, JSON [{kid, key (base64, ≥ 32 bytes)}]; the first encrypts (src/ci/at-rest.ts). */
  CI_SECRETS_KEYS?: string;
  /**
   * R2's S3 API, so import parts go straight to the bucket by presigned URL (src/presign.ts):
   * the account's endpoint (https://<account>.r2.cloudflarestorage.com), the packs bucket's
   * name, and an API token's S3 credentials, as secrets. Unset: parts come through the Worker.
   */
  R2_S3_ENDPOINT?: string;
  R2_BUCKET?: string;
  /** Secret: see R2_S3_ENDPOINT. */
  R2_ACCESS_KEY_ID?: string;
  /** Secret: see R2_S3_ENDPOINT. */
  R2_SECRET_ACCESS_KEY?: string;
  /** The web UI Worker (apps/web). Optional so the gateway runs without it. */
  WebService?: Fetcher;
  /** Rate limits: anonymous callers per IP (the Workers rate-limiting binding; accounts/ratelimit.ts). Required: without it, anonymous callers are refused (auth/client.ts withinAnonLimit). */
  AnonLimiter: RateLimit;
  /** Rate limits: anonymous git's POSTs per IP, apart from the API's (auth/client.ts withinGitLimit). Required as AnonLimiter is. */
  GitLimiter: RateLimit;
  /** Rate limits: anonymous git conversations begun (GET info/refs) per IP (auth/client.ts withinGitStartLimit). Required as AnonLimiter is. */
  GitStartLimiter: RateLimit;
  /**
   * Plans (src/plans, docs/selfhost/deploy.md "Plans and limits"): JSON plan definitions.
   * Unset: no plans, no limits, no metering; githost as self-hosters know it.
   */
  PLANS?: string;
  /**
   * Sign-up (src/signin, docs/selfhost/signin.md): "open" lets anyone with a verified email join
   * once the instance is claimed, until an administrator sets a policy. Unset: invite only.
   */
  SIGNIN_JOIN?: string;
  /** The engine container's idle time in ms before it sleeps (src/container.ts; default 120000, 2 minutes). */
  ENGINE_IDLE_MS?: string;
  /** The engine classes' object limits, "<basic>,<standard-1>[,…]" (engine-size.ts); tests make them tiny. */
  ENGINE_CLASS_OBJECTS?: string;
  /** The engine classes' pack-byte limits, "<basic>,<standard-1>[,…]" (engine-size.ts); tests make them tiny. */
  ENGINE_CLASS_BYTES?: string;
  /** The CI runner's idle tail in ms (default 300000). */
  RUNNER_IDLE_MS?: string;
  /** Tests only (tests/api/limits.ts, through GITHOST_RATE_LIMITS): JSON overrides of the rate limits. Never set in production. */
  RATE_LIMITS?: string;
  /**
   * Sign-in with providers (src/signin/, docs/selfhost/signin.md). Each provider is enabled when its client
   * id (a var) and secret (a secret) are set, and AUTH_SECRET (a secret: ≥ 32 random bytes) signs
   * the flow's short-lived cookies.
   */
  AUTH_SECRET?: string;
  AUTH_GITHUB_CLIENT_ID?: string;
  AUTH_GITHUB_CLIENT_SECRET?: string;
  /** GitHub Enterprise Server (or the local mock): its web origin, and its API base if not <origin>/api/v3. */
  AUTH_GITHUB_URL?: string;
  AUTH_GITHUB_API_URL?: string;
  AUTH_GOOGLE_CLIENT_ID?: string;
  AUTH_GOOGLE_CLIENT_SECRET?: string;
  /** Tests only: the local mock IdP standing in for https://accounts.google.com. */
  AUTH_GOOGLE_ISSUER?: string;
  /** A generic OIDC provider (Okta, Entra ID, Google Workspace, Keycloak, …) by issuer URL. */
  AUTH_OIDC_ISSUER?: string;
  AUTH_OIDC_CLIENT_ID?: string;
  AUTH_OIDC_CLIENT_SECRET?: string;
  /** What the sign-in page calls it ("Okta", "Acme SSO"); default "Single sign-on". */
  AUTH_OIDC_NAME?: string;
  /** Secret: the setup command's one-time code for claiming the instance as its first administrator. */
  ADMIN_CLAIM?: string;
  /** Billing (docs/selfhost/deploy.md "Billing with Stripe"), off unless both secrets and PLANS are set. Secret: Stripe's API key. */
  STRIPE_SECRET_KEY?: string;
  /** Secret: the webhook endpoint's signing secret (whsec_…). */
  STRIPE_WEBHOOK_SECRET?: string;
  /** Optional: a customer portal configuration id (bpc_…); default: the Stripe account's default. */
  STRIPE_PORTAL_CONFIGURATION?: string;
  /** Tests only: where the Stripe API is (stripe-mock); default https://api.stripe.com. */
  STRIPE_API_BASE?: string;
}

/** A repository's Durable Object, by `owner/name` (any case). */
export function repoStub(env: Env, fullName: string) {
  return env.REPO.get(env.REPO.idFromName(fullName.toLowerCase()));
}

/** A tenant's Durable Object, by the tenant's id (its root account's; the directory's tenants). */
export function tenantStub(env: Env, tenant: number) {
  return env.TENANT.get(env.TENANT.idFromName(tenantDoName(tenant)));
}

/** A registered runner's queue (src/runners/runner-queue.ts), by the runner's id. */
export function runnerQueueStub(env: Env, runner: string) {
  return env.RUNNER_QUEUE.get(
    env.RUNNER_QUEUE.idFromName(runnerQueueDoName(runner)),
  );
}

// The object names of the Domains rebuilt in the owner's shape. A claims seal's `aud` names its
// targets by these (auth/claims.ts), and each Domain checks it against its own name, so the stub
// and the audience are built by the same function and can't drift. Account, Inbox and Repo are a
// letter and the numeric id (no colon: plat-retire's spelling), and so is Tenant (`t`, the name
// its objects already have). RunnerQueue keeps today's name, the runner's id alone (16 lowercase
// hex, accounts/account.ts addRunner), so its objects don't move; the two forms stay apart by
// length (see OBJECT_NAME).

/** The Account Domain's object name for account `id`. */
export function accountDoName(id: number): string {
  return "a" + String(id);
}

/** The Inbox Domain's object name for account `id`. */
export function inboxDoName(id: number): string {
  return "i" + String(id);
}

/** The Repo Domain's object name for repository `id`. */
export function repoDoName(id: number): string {
  return "r" + String(id);
}

/** The Tenant Domain's object name for tenant `id` (its root account's id). */
export function tenantDoName(id: number): string {
  return "t" + String(id);
}

/** The RunnerQueue Domain's object name for runner `runner` (its registration id). */
export function runnerQueueDoName(runner: string): string {
  return runner;
}

/**
 * A well-formed object name from the helpers above: a letter and an id of at most 14 digits (ids
 * are autoincrement and far below 10^14), or a runner's 16 hex digits. A letter name is at most 15
 * characters and a runner's exactly 16, so `a` and 15 digits, which is also hex, can't be both.
 */
export const OBJECT_NAME = /^(?:[airt][1-9][0-9]{0,13}|[0-9a-f]{16})$/;

/**
 * An account as storage addresses it: its id, which is never reused, and its login, which a retired
 * agent gives up. Every caller that has both passes both (scoped agents, phase 2).
 */
export interface AccountKey {
  readonly id: number;
  readonly login: string;
}

/**
 * An account's Durable Object, by its key. Still addressed by login until phase 2's flip, which
 * changes only this function and the Inbox's to address by id.
 */
export function accountStub(env: Env, key: AccountKey) {
  return env.ACCOUNT.get(env.ACCOUNT.idFromName(key.login.toLowerCase()));
}

/**
 * An account's Durable Object from a name alone (any case): a URL's `/users/:login`, a grant's
 * login. Phase 2's piece 2 gives each of these sites the id; test/account-key.test.ts counts them.
 */
export function accountStubByLogin(env: Env, login: string) {
  return env.ACCOUNT.get(env.ACCOUNT.idFromName(login.toLowerCase()));
}

/**
 * An agent's owner's Account DO: by key once its id is known (`ownerId`, null only until the
 * account's alarm backfills it), else by login. The cutover's import fills every id, so after it
 * the login form is never taken.
 */
export function ownerStub(env: Env, owner: string, ownerId: number | null) {
  return ownerId !== null
    ? accountStub(env, { id: ownerId, login: owner })
    : accountStubByLogin(env, owner);
}

export { validRepoName } from "./accounts/names";

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  return crypto.subtle.timingSafeEqual(ea, eb);
}

/** PUBLIC_ORIGIN without its trailing slashes; unset and empty are both undefined. */
export function configuredOrigin(env: Env): string | undefined {
  const o = env.PUBLIC_ORIGIN?.replace(/\/+$/, "");
  return o === "" ? undefined : o;
}

/** The origin repo URLs are built from: PUBLIC_ORIGIN, or the request's own origin. */
export function publicOrigin(env: Env, url: URL): string {
  return configuredOrigin(env) ?? url.origin;
}
