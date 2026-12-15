// Who a request is (program design/mcp.md, "Authentication, once per request"): the bearer it
// presents, turned into auth's principal seal once and cached by the credential's sha256. Identity
// only: what the principal may do is each Domain's to decide from its own rows.
import type { IssuerName, Principal } from "@githost/lib/claims";

/** A request whose bearer verified. */
interface Caller {
  /** The seal cache's key for the bearer: its sha256, so the cache holds no credential. */
  readonly sealKey: string;
  /** auth's principal seal for the bearer, addressed to VERIFY_AUD. */
  readonly seal: string;
  /** The seal, opened: who is asking, and the credential's own ceiling. */
  readonly principal: Principal;
}

/** What authenticating a request came to. */
type CallerOutcome =
  | { readonly kind: "caller"; readonly caller: Caller }
  /** No credential, or auth refused it: 401 with WWW-Authenticate, saying `message`. */
  | { readonly kind: "refused"; readonly message: string }
  /** Shed, or auth's meter refused: 429 with Retry-After. */
  | { readonly kind: "limited"; readonly retryAfter: number };

/**
 * The Workers a seal is asked for: the ones this request may call. mcp itself, since SessionDomain
 * opens the seal its service claim nests; auth, whose Account whoami (and in time the session and
 * supervisor tools) reads; and repo, whose Domains the other tools call.
 */
const VERIFY_AUD: readonly IssuerName[] = ["mcp", "auth", "repo"];

/** The bearer of an Authorization header, or undefined for none or another scheme. */
function bearerOf(authorization: string | null): string | undefined {
  if (authorization === null) return undefined;
  return /^Bearer\s+(\S+)$/i.exec(authorization.trim())?.[1];
}

/** Whether a principal acts through a person's connector (an OAuth client of mcp's). */
function isConnector(principal: Principal): boolean {
  return principal.kind === "connector";
}

export type { Caller, CallerOutcome };
export { VERIFY_AUD, bearerOf, isConnector };
