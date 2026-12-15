// Who a request is (program design/api.md, "A request"): the bearer it presents, turned into auth's
// principal seal once and cached by the credential's sha256. Identity only: what the principal may
// do is each Domain's (or, for an administrator's route, auth's) to decide.
import type { IssuerName, Principal } from "@githost/lib/claims";
import type { State as RateState } from "@githost/lib/ratelimit";

/** A request whose bearer verified. */
interface Caller {
  /** The seal cache's key for the bearer: its sha256, so the cache holds no credential. */
  readonly sealKey: string;
  /** auth's principal seal for the bearer, addressed to VERIFY_AUD. */
  readonly seal: string;
  /** The seal, opened: who is asking, and the credential's own ceiling. */
  readonly principal: Principal;
  /** The account's rate state after this request's charge (null when nothing was metered). */
  readonly rate: RateState | null;
}

/** What authenticating a request came to. */
type CallerOutcome =
  | { readonly kind: "caller"; readonly caller: Caller }
  /** auth refused the credential: 401. */
  | { readonly kind: "refused" }
  /** Shed: 429 with Retry-After. */
  | { readonly kind: "limited"; readonly retryAfter: number }
  /** The account's limit refused it: GitHub's 403 (primary) or 429 (secondary), with its state. */
  | {
      readonly kind: "over";
      readonly rate: RateState;
      readonly principal: Principal | undefined;
    };

/**
 * The Workers a seal is asked for: api itself, which opens it; auth, whose routes api calls; and
 * repo, whose Domains the REST surface will call on the seal.
 */
const VERIFY_AUD: readonly IssuerName[] = ["api", "auth", "repo"];

/**
 * The token an Authorization header presents, as GitHub reads it: `Bearer <t>` or `token <t>`.
 * Undefined for no header, and for one that presents nothing this reads (malformedAuthorization).
 */
function bearerOf(authorization: string | null): string | undefined {
  if (authorization === null) return undefined;
  return /^(?:Bearer|token)\s+(\S+)$/i.exec(authorization.trim())?.[1];
}

/**
 * An Authorization header that's there but presents no token this reads (another scheme, Basic,
 * a blank bearer): refused 401 Bad credentials, as main refused it, never read as no one, so a
 * client whose credential is mangled hears so instead of being served as a stranger.
 */
function malformedAuthorization(authorization: string | null): boolean {
  return authorization !== null && bearerOf(authorization) === undefined;
}

export type { Caller, CallerOutcome };
export { VERIFY_AUD, bearerOf, malformedAuthorization };
