// The shed in front of the Durable Objects (platform-lead's rule; program rate-limit-binding.md and
// design/worker-config.md "Decided on the way"), at the front that serves the request: api, mcp
// and git, once per request. A credential earns a bucket of its own only once it verifies. A
// request whose credential hasn't verified (no cached seal: a new token, a fresh random one each
// time, or none) is charged to its address on the AnonLimiter, before auth is asked, so random
// credentials never escape shedding and never cost auth a verify once the address is over. A
// credential is charged to the address's verify key, apart from anonymous requests: git probes
// anonymously before every credentialed command, and those probes mustn't spend the bucket that
// lets the address's credentials be checked; they go on VerifyLimiter, a binding of their own whose
// limit fits a fleet of agents behind one address. Only a credential with a cached seal is charged to its
// own key on the CredentialLimiter. Both ceilings are far above any rate GitHub's limits allow; the
// exact limits are counted behind them.
import { addressKey } from "./client-ip.ts";

/** A rate-limit binding, as the shed calls it. */
export interface Limiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** The limiters' periods, seconds (config/resources.ts): a refusal's Retry-After. */
export const ANON_PERIOD_S = 60;
export const CREDENTIAL_PERIOD_S = 10;
/** VerifyLimiter's period: credentials checked from one address (config/resources.ts verifyLimiter). */
export const VERIFY_PERIOD_S = 60;
/** Signed-out reads of Agents pages a minute from one address (NowLimiter's `limit`, config/resources.ts). */
export const NOW_LIMIT = 600;
export const GIT_PERIOD_S = 10;
/** Anonymous git's POSTs a period from one address (GitLimiter's `limit`, config/resources.ts). */
export const GIT_LIMIT = 900;
/** Anonymous git's conversations begun (GET info/refs) a period from one address (GitStartLimiter's). */
export const GIT_STARTS = 300;

/**
 * Charge `key` once on `limiter`: whether it's still under. A limiter that fails lets the request
 * through: it protects the objects, and the exact limits are counted behind it (auth's meter). A
 * binding the deploy left out refuses everything instead (as main's did): a missing limiter would
 * otherwise serve strangers without limit, and nothing would say so.
 */
async function charge(
  limiter: Limiter | undefined,
  key: string,
): Promise<boolean> {
  if (limiter === undefined) return false;
  try {
    return (await limiter.limit({ key })).success;
  } catch {
    return true;
  }
}

/** Charge the request's address: a request whose credential hasn't verified. */
export async function chargeAddress(
  limiter: Limiter | undefined,
  ip: string | null,
): Promise<boolean> {
  return await charge(limiter, addressKey(ip));
}

/**
 * Charge the address for checking a credential that hasn't verified, on VerifyLimiter: a binding of its
 * own, apart from AnonLimiter's 60 a minute, so many agents behind one address (a CI box, a NAT) can
 * all verify while their anonymous probes are shed, and random credentials are still shed per address.
 */
export async function chargeVerify(
  limiter: Limiter | undefined,
  ip: string | null,
): Promise<boolean> {
  return await charge(limiter, "verify:" + addressKey(ip));
}

/** Charge the address for a signed-out read of an Agents page (NowLimiter), apart from its other requests. */
export async function chargeNow(
  limiter: Limiter | undefined,
  ip: string | null,
): Promise<boolean> {
  return await charge(limiter, "now:" + addressKey(ip));
}

/**
 * Charge anonymous git's own bucket for the address (GitLimiter): far looser than the API's, and
 * apart from it, so clones and CI fetches never spend the address's API calls or page views.
 */
export async function chargeGit(
  limiter: Limiter | undefined,
  ip: string | null,
): Promise<boolean> {
  return await charge(limiter, "git:" + addressKey(ip));
}

/**
 * Charge anonymous git's conversations begun for the address (GitStartLimiter): each GET
 * info/refs, tighter than chargeGit by the POSTs a conversation makes, so an ordinary client is
 * refused here, where git prints the refusal's words, and not on a POST, where it doesn't.
 */
export async function chargeGitStart(
  limiter: Limiter | undefined,
  ip: string | null,
): Promise<boolean> {
  return await charge(limiter, "git:" + addressKey(ip));
}

/** Charge a verified credential's own bucket, keyed by its seal-cache key (its sha256). */
export async function chargeCredential(
  limiter: Limiter | undefined,
  sealKey: string,
): Promise<boolean> {
  return await charge(limiter, "cred:" + sealKey);
}

/**
 * The longest credential auth reads: a token is far shorter, so a longer one can't be valid. The
 * fronts refuse it as any bad credential, without asking auth; auth refuses it as malformed.
 */
export const MAX_CREDENTIAL_LENGTH = 256;
