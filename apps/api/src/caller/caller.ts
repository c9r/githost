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
  /** auth refused the credential: 401, saying `message`. */
  | { readonly kind: "refused"; readonly message: string }
  /** Shed: 429 with Retry-After. */
  | {
      readonly kind: "limited";
      readonly retryAfter: number;
      /** Shed checking a new credential from this address (VerifyLimiter), not the caller's own limit. */
      readonly verify?: true | undefined;
    }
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
 * The token an Authorization header presents, as GitHub reads it: `Bearer <t>`, `token <t>`, or
 * HTTP Basic with the token as its password (`curl -u login:token`; the login isn't read, the
 * token says who). Undefined for no header, and for one that presents nothing this reads
 * (malformedAuthorization): another scheme, a blank token, Basic that isn't base64 `login:token`.
 */
function bearerOf(authorization: string | null): string | undefined {
  if (authorization === null) return undefined;
  const header = authorization.trim();
  const bare = /^(?:Bearer|token)\s+(\S+)$/i.exec(header)?.[1];
  if (bare !== undefined) return bare;
  const basic = /^Basic\s+([A-Za-z0-9+/]+={0,2})$/i.exec(header)?.[1];
  if (basic === undefined) return undefined;
  let decoded: string;
  try {
    decoded = atob(basic);
  } catch {
    return undefined;
  }
  const colon = decoded.indexOf(":");
  const token = colon < 0 ? "" : decoded.slice(colon + 1);
  return /^\S+$/.test(token) ? token : undefined;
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
