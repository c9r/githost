// mcp's sender (design/lib.md, "Minting lives in each Worker's sender code"): the service claims mcp
// signs with its own SERVICE_KEYS, S(mcp, purpose) `on` the request's principal seal, addressed to
// the one Worker called. The only module of mcp that imports @githost/lib/claims-sign
// (.oxlintrc.json holds it), so nothing else in mcp can sign.
//
// Claims are cached per isolate by (callee, purpose, seal) with lib's cache, until 10 s before
// their exp, so a tool's calls to one Worker sign once. A claim expires no later than the seal it
// nests: the callee opens both, and a claim outliving its seal would be refused there.
import {
  createCache,
  getCached,
  putCached,
  serviceCacheKey,
  type CacheActing,
} from "@githost/lib/claims-cache";
import { CLAIMS_MS, sealExpiry, type IssuerName } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { HttpError } from "@githost/lib/http-error";

/** When the seal a claim nests expires; no limit for an anonymous claim. */
function nestedExpiry(acting: ServiceActing): number {
  if (acting.kind === "anonymous") return Number.MAX_SAFE_INTEGER;
  const exp = sealExpiry(acting.seal);
  if (exp === undefined)
    throw new HttpError({
      status: 500,
      type: "claims-invalid",
      message: "auth answered a seal mcp can't read",
    });
  return exp;
}

/** At most this many claims per isolate; past it the least recently used goes. */
const SERVICE_CACHE_MAX = 1000;

const cache = createCache(SERVICE_CACHE_MAX);

/**
 * Who a claim acts for: `on` the principal seal auth answered for the request's credential
 * (verbatim), or `anonymous` for auth's verify, where the credential in the body is the authority.
 */
type ServiceActing = Exclude<CacheActing, { readonly kind: "for" }>;

/** One claim to sign: to whom, why, acting for whom, for which request. */
interface ServiceClaimRef {
  readonly callee: IssuerName;
  readonly purpose: string;
  readonly acting: ServiceActing;
  /** The request's id, for the callee's logs. */
  readonly rid: string;
}

/** S(mcp, ref.purpose) acting as ref.acting for ref.callee: cached, or signed with `serviceKeys` (SERVICE_KEYS). */
async function serviceClaim(
  serviceKeys: string,
  ref: ServiceClaimRef,
  now: number,
): Promise<string> {
  // sha256 of the seal: crypto, not storage, and nothing here is shared state but the cache.
  const key = await serviceCacheKey(ref);
  const cached = getCached(cache, key, now);
  if (cached !== undefined) return cached;
  const exp = Math.min(now + CLAIMS_MS, nestedExpiry(ref.acting));
  // The key import is cached by lib; signing is crypto. Neither touches shared state.
  const signingKey = await importSigningKey(serviceKeys, {
    iss: "mcp",
    ring: "service",
  });
  const token = await signClaims(
    signingKey,
    {
      sub:
        ref.acting.kind === "on"
          ? { kind: "service", purpose: ref.purpose, on: ref.acting.seal }
          : { kind: "service", purpose: ref.purpose, anonymous: true },
      aud: [ref.callee],
      exp,
      rid: ref.rid,
    },
    now,
  );
  putCached(cache, key, { token, exp }, now);
  return token;
}

export type { ServiceActing, ServiceClaimRef };
export { serviceClaim };
