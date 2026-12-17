// The engine Worker's environment (config/workers.ts and resources.ts): its own Domains, R2, the
// pack-job queue, its service key, and the verifier's public keys. It binds nothing in the platform.
import type {
  DurableObjectNamespace,
  Queue,
  R2Bucket,
} from "@cloudflare/workers-types";
import type { WorkerVersionMetadata } from "@cloudflare/workers-types";
import type { BackupDomain } from "./backup-domain.ts";
import type { ContainerDomain } from "./container-domain.ts";
import type { EngineDomain } from "./engine-domain.ts";
import type { JobDomain } from "./job-domain.ts";
import type { RunnerDomain } from "./runner-domain.ts";

interface EngineEnv {
  readonly EngineDomain: DurableObjectNamespace<EngineDomain>;
  readonly JobDomain: DurableObjectNamespace<JobDomain>;
  /** Retired (runner-domain.ts); nothing here calls it. */
  readonly RunnerDomain: DurableObjectNamespace<RunnerDomain>;
  readonly ContainerDomain: DurableObjectNamespace<ContainerDomain>;
  /** The instance's scheduled backup (backup-domain.ts). */
  readonly BackupDomain: DurableObjectNamespace<BackupDomain>;
  /** Its upload's version: the tag is the commit a deploy uploaded from (config/workers.ts `version`); absent in tests. */
  readonly VERSION?: WorkerVersionMetadata | undefined;
  /**
   * The commit a deploy uploaded from, as a plain variable: what a version made by a secret's change
   * keeps when it loses VERSION's tag (backup-start.ts). Absent before a deploy sets it.
   */
  readonly GITHOST_COMMIT?: string | undefined;
  /**
   * The backup bucket, as the backup Container reaches it (scripts/backup-upload.ts targetFromEnv): its S3
   * endpoint, its name, and a token for that bucket alone. Unset: no scheduled backup starts.
   */
  readonly BACKUP_R2_ENDPOINT?: string | undefined;
  readonly BACKUP_R2_BUCKET?: string | undefined;
  readonly BACKUP_R2_ACCESS_KEY_ID?: string | undefined;
  readonly BACKUP_R2_SECRET_ACCESS_KEY?: string | undefined;
  /** Agents' home folders, saved from their containers: `<runner id>/<name>` (agent-egress.ts). */
  readonly folders: R2Bucket;
  /** Packs, archives, CI logs and artifacts: this Worker is their only writer of packs. */
  readonly packs: R2Bucket;
  /** Pack-job reports, to repo's consumer. */
  readonly PackJobQueue: Queue;
  /** The engine's own Ed25519 ring: what the Container's credentials derive from (egress-auth.ts). */
  readonly SERVICE_KEYS: string;
  /** The verifier's public keys: repo's, for pack grants. */
  readonly PRINCIPAL_PUBLIC_KEYS: string;
  readonly SERVICE_PUBLIC_KEYS: string;
  /** The native engine's address, where no Container runs (local development and tests). */
  readonly ENGINE_URL: string;
  /** Idle time in ms before the Container sleeps; "" is the default, 2 minutes. */
  readonly ENGINE_IDLE_MS: string;
  /** Tests' and operators' class limits (engine-size.ts engineClasses); "" keeps the built-in ones. */
  readonly ENGINE_CLASS_OBJECTS: string;
  readonly ENGINE_CLASS_BYTES: string;
  /** The CI runner's address, where no Container runs; "" when it has none. */
  readonly RUNNER_URL: string;
  /**
   * The native runner's door (x-githost-secret), and what a Container's own is derived from
   * (runner-start.ts); "": no runner.
   */
  readonly RUNNER_SECRET: string;
  /** The instance's public origin: where JobEgress sends a job's own calls. */
  readonly RUNNER_GATEWAY: string;
  /**
   * What opens the Claude keys people give githost, `[{kid, privateJwk}]`: this Worker's alone, used for
   * one call at a time (agent-githost.ts). auth keeps them, sealed, and can't open them.
   */
  readonly CLAUDE_KEYS: string;
  /**
   * What opens the keys people save for their programs, `[{kid, privateJwk}]`: this Worker's alone, used
   * for one request at a time (index.ts KeyDoor), and what agents' stand-ins are derived from
   * (agent-keys.ts). Unset: no container gets a key, and none starts any differently.
   */
  readonly KEYS_PRIVATE_KEYS?: string | undefined;
  /**
   * The operator's own Claude sign-in token, for their own account's agents and no one else's, when
   * they run githost for themselves (auth's claude.ts runsOnToken). Never in a container, and never
   * kept by githost for anybody: the operator sets and removes it as this Worker's secret.
   */
  readonly CLAUDE_TOKEN?: string | undefined;
  /** The owner's claude.ai sign-in, `.credentials.json`'s JSON, for CLAUDE_LOGIN_ACCOUNT's agents (agent-login.ts). */
  readonly CLAUDE_LOGIN?: string | undefined;
  /** The account whose opted-in agents may hold CLAUDE_LOGIN, or "". */
  readonly CLAUDE_LOGIN_ACCOUNT: string;
  /** The half that seals a sign-in for auth to keep (the public half of CLAUDE_KEYS). */
  readonly CLAUDE_PUBLIC_KEYS: string;
  /** The account it's for, as auth's; "" for none. */
  readonly CLAUDE_TOKEN_ACCOUNT: string;
  /** The longest an agent's container runs at a stretch, in minutes; "" for a day. */
  readonly AGENT_MAX_MINUTES: string;
  /** Claude's API's origin: https://api.anthropic.com, or a test's stand-in, which gets made-up keys only. */
  readonly CLAUDE_API: string;
}

export type { EngineEnv };
