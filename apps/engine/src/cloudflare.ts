// The engine Worker's environment (config/workers.ts and resources.ts): its own Domains, R2, the
// pack-job queue, its service key, and the verifier's public keys. It binds nothing in the platform.
import type {
  DurableObjectNamespace,
  Queue,
  R2Bucket,
} from "@cloudflare/workers-types";
import type { EngineDomain } from "./engine-domain.ts";

interface EngineEnv {
  readonly EngineDomain: DurableObjectNamespace<EngineDomain>;
  readonly RunnerDomain: DurableObjectNamespace;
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
  /** The runner's door (x-githost-secret), and its Container's GITHOST_RUNNER_SECRET; "": no runner. */
  readonly RUNNER_SECRET: string;
  /** The origin serving /api/runner, which a runner Container reports to (GITHOST_GATEWAY). */
  readonly RUNNER_GATEWAY: string;
}

export type { EngineEnv };
