// The git Worker's bindings (config/workers.ts: git → auth, repo; apps/git/resources.ts), named as
// config/worker-config.ts names them. git holds one secret, its own SERVICE_KEYS (design/secrets.md).
import type { Fetcher, RateLimit } from "@cloudflare/workers-types";
import type { DomainStreamStub } from "@githost/lib/domain-fetch-stream";

export interface GitEnv {
  /** auth's service scope: `/service/credentials/verify` only. */
  readonly AuthService: DomainStreamStub;
  /** repo's service scope: `/git/refs`, `/git/fetch`, `/git/receive`. */
  readonly RepoService: Fetcher;
  /** What hasn't verified, by IP: signed-out callers, and credentials auth hasn't vouched for yet. */
  readonly AnonLimiter: RateLimit;
  /** A verified credential's own bucket, keyed by its seal-cache key (@githost/lib/shed). */
  readonly CredentialLimiter: RateLimit;
  /** Credentials checked per IP address: a request whose credential no isolate has a seal for (config/resources.ts verifyLimiter). */
  readonly VerifyLimiter: RateLimit;
  /** Anonymous git's POSTs per address, apart from AnonLimiter (@githost/lib/shed chargeGit). */
  readonly GitLimiter: RateLimit;
  /** Anonymous git's conversations begun (GET info/refs) per address (@githost/lib/shed chargeGitStart). */
  readonly GitStartLimiter: RateLimit;
  /** git's own Ed25519 ring, `[{kid, privateJwk}]`: it signs git's service claims. */
  readonly SERVICE_KEYS: string;
  readonly PRINCIPAL_PUBLIC_KEYS: string;
  readonly SERVICE_PUBLIC_KEYS: string;
}
