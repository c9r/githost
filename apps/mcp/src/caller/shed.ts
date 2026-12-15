// mcp's shed (platform-lead's rule; design/worker-config.md "Decided on the way"): a credential
// earns a bucket of its own only once it verifies. A request whose credential hasn't verified (no
// cached seal: a new token, a fresh random one each time, or none) is charged to its address on the
// AnonLimiter, before auth is asked, so random credentials never escape shedding and never cost auth
// a verify once the address is over. A refused credential has been charged to the address already.
// Only a credential with a cached seal is charged to its own key on the CredentialLimiter.
import type { Limiter } from "../cloudflare.ts";

/** The limiters' periods, seconds (config/resources.ts): a refusal's Retry-After. */
const ANON_PERIOD_S = 60;
const CREDENTIAL_PERIOD_S = 10;

/**
 * An address as the anonymous limit counts it: IPv4 whole, IPv6 by its /64. The same key web's
 * shed uses (apps/web/src/lib/services/identity.ts), so the one AnonLimiter namespace counts one
 * address once across the fronts.
 */
function addressKey(ip: string | null): string {
  if (ip === null || ip === "") return "anon:unknown";
  if (!ip.includes(":")) return "anon:" + ip;
  // Expand `::` so the first four groups are the /64.
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const h = head === "" ? [] : head.split(":");
  const t = tail === "" ? [] : tail.split(":");
  const groups = ip.includes("::")
    ? [...h, ...Array<string>(8 - h.length - t.length).fill("0"), ...t]
    : h;
  return (
    "anon:" +
    groups
      .slice(0, 4)
      .map((g) => g.replace(/^0+(?=.)/, ""))
      .join(":") +
    "::/64"
  );
}

/**
 * Charge `key` once on `limiter`: whether it's still under. A limiter that fails lets the request
 * through, as the router's shed does: it protects the objects, and the exact limits are counted
 * behind it (auth's meter).
 */
async function charge(limiter: Limiter, key: string): Promise<boolean> {
  try {
    return (await limiter.limit({ key })).success;
  } catch {
    return true;
  }
}

/** Charge the request's address: a request whose credential hasn't verified. */
async function chargeAddress(
  limiter: Limiter,
  ip: string | null,
): Promise<boolean> {
  return await charge(limiter, addressKey(ip));
}

/** Charge a verified credential's own bucket, keyed by its seal-cache key (its sha256). */
async function chargeCredential(
  limiter: Limiter,
  sealKey: string,
): Promise<boolean> {
  return await charge(limiter, "cred:" + sealKey);
}

export {
  ANON_PERIOD_S,
  CREDENTIAL_PERIOD_S,
  addressKey,
  chargeAddress,
  chargeCredential,
};
