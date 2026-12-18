// The repo Worker's environment, named so it can't collide with another Worker's (backend-domain,
// "Worker entrypoint files"). Binding names: PascalCase for DOs, services and queues, lowercase for
// D1, R2 and KV, SCREAMING_SNAKE for secrets and vars. The config (cloudflare.config.ts) declares
// exactly these, and the binding check holds the two equal.
import type {
  D1Database,
  DurableObjectNamespace,
  Fetcher,
  KVNamespace,
  Queue,
  R2Bucket,
  WorkerVersionMetadata,
} from "@cloudflare/workers-types";

interface RepoEnv {
  /** The Domains this Worker defines. */
  readonly RepoDomain: DurableObjectNamespace;
  readonly TenantDomain: DurableObjectNamespace;
  readonly InboxDomain: DurableObjectNamespace;
  readonly RunnerQueueDomain: DurableObjectNamespace;
  /** A fork network's ledger (forks.md): repo's alone, bound by no other Worker. */
  readonly NetworkDomain: DurableObjectNamespace;
  /** A repository's keys, and who may use them (src/keys). */
  readonly KeysDomain: DurableObjectNamespace;
  /** A Project, GitHub's (src/projects). */
  readonly ProjectDomain: DurableObjectNamespace;
  /** The engine Worker's Domains (repo → engine). */
  readonly EngineDomain: DurableObjectNamespace;
  /** The readers, `reader-<i>`, which build fetches for any repository (git/readers.ts). */
  readonly EngineReader: DurableObjectNamespace;
  readonly JobDomain: DurableObjectNamespace;
  readonly ContainerDomain: DurableObjectNamespace;
  /** The engine's and the hooks leaf's services (config/workers.ts: repo → {engine, hooks}). */
  readonly EngineService: Fetcher;
  readonly HooksService: Fetcher;
  /** D1: repo writes `directory.repos` and reads `directory.accounts`; it's the only writer of `facts`. */
  readonly directory: D1Database;
  readonly facts: D1Database;
  /** R2 (the engine's bucket): repo writes CI logs, artifacts and caches, release assets and exports. */
  readonly packs: R2Bucket;
  /** KV: rendered Markdown, keyed by source hash, renderer version and context. */
  readonly rendered: KVNamespace;
  /**
   * KV: the read caches the Repo DO keeps (system-design.md, "Read caches kept by the owning DO"):
   * content-addressed code reads (code-cache.ts) under `code/`.
   */
  readonly reads: KVNamespace;
  /** Webhook deliveries, consumed by this Worker. */
  readonly HookDeliveriesQueue: Queue;
  /** RunnerQueue's session moves, consumed in auth (Account applies each past its last seq). */
  readonly SessionMovedQueue: Queue;
  /** The Inbox's wakes and "took"s, consumed in auth (design/inbox.md). */
  readonly WakeQueue: Queue;
  /** A hook's `$.start`, consumed in auth, which checks it at the agent and answers here. */
  readonly ModStartQueue: Queue;
  readonly MemberLeftQueue: Queue;
  /** A payer's plan limits crossed (80%, 100%), consumed in auth, which tells its people. */
  readonly UsageNoticeQueue: Queue;
  /** githost tokens a refused push held, consumed in auth, which ends them at their holders' Accounts. */
  readonly CredentialLeakedQueue: Queue;

  /**
   * Which upload this code is (config/workers.ts `version`): its tag is the commit deployed. The
   * Vitest pool binds none; `GET /version` answers null then.
   */
  readonly VERSION?: WorkerVersionMetadata | undefined;
  /** The commit a deploy uploaded from, as a plain variable a secret's change keeps when the version loses its tag (lib's code-version.ts). */
  readonly GITHOST_COMMIT?: string | undefined;

  /** repo's own Ed25519 ring (secrets.md): service claims, grants, job tokens. */
  readonly SERVICE_KEYS: string;
  /** Seals CI secrets and webhook secrets at rest, with rotation slots. */
  readonly DATA_KEYS: string;
  /** Who a saved key is sealed to, `{kid: publicJwk}`: the engine, which alone opens one. */
  readonly KEYS_PUBLIC_KEYS: string;
  /** The Inbox's Web Push signing key pair, `{publicKey, privateKey}`; "" is unset, and nothing is pushed. */
  readonly VAPID_KEYS: string;
  /** auth's principal public keys. */
  readonly PRINCIPAL_PUBLIC_KEYS: string;
  /** Every issuer's service public keys: `{ issuer: { kid: jwk } }`. */
  readonly SERVICE_PUBLIC_KEYS: string;
  /** The instance's public origin, for URLs in webhook bodies and job environments. */
  readonly PUBLIC_ORIGIN: string;
  /** The operator's contact (`mailto:` or `https:`) Web Push names; "" for the instance's own. */
  readonly VAPID_SUBJECT: string;
  /** The documented operator setting: push service origins beyond the browser vendors' (comma-separated). */
  readonly PUSH_ORIGINS?: string | undefined;
  /** Every host the instance answers on, comma-separated (config/worker-config.ts ownHostsOf). */
  readonly OWN_HOSTS?: string | undefined;
  /**
   * A local host's settle waits, as a factor of production's (inbox slots-ops settleFactor): "0.1"
   * is a tenth of each wait and ceiling. Unset, or anything not in (0, 1], is production's. Never
   * set on a deploy: serve passes GITHOST_NOTIFY_SETTLE, for suites that wait on what settles.
   */
  readonly NOTIFY_SETTLE?: string | undefined;
  /**
   * How many readers build fetches (git/readers.ts): `reader-0` … `reader-<N-1>`. "" or "0": none,
   * and every fetch that needs a build goes to the repository's own EngineDomain, as before.
   */
  readonly ENGINE_READERS?: string | undefined;
  /**
   * R2's S3 API, so import parts go straight to the packs bucket by presigned URL
   * (@githost/lib/presign): the account's endpoint and the bucket's name, as vars; an API token's
   * S3 credentials, as secrets. "" is unset: parts come through RepoService.
   */
  readonly R2_S3_ENDPOINT?: string | undefined;
  readonly R2_BUCKET?: string | undefined;
  readonly R2_ACCESS_KEY_ID?: string | undefined;
  readonly R2_SECRET_ACCESS_KEY?: string | undefined;
}

export type { RepoEnv as Env };
