// api's sender (design/lib.md, "Minting lives in each Worker's sender code"): the service claims api
// signs with its own SERVICE_KEYS, addressed to the one Worker called. The only module of api that
// imports @githost/lib/claims-sign (.oxlintrc.json holds it), so nothing else in api can sign.
// A claim acts:
// - `anonymous`: auth's verify (the credential in the body is the authority), and the acceptance
//   interface's calls, whose authority is S(api, acceptance) itself after api checked
//   ACCEPTANCE_TOKEN;
// - `for` a principal id: auth's administrators' routes, which ask that account whether it is one;
// - `on` a principal seal, verbatim: a Domain call for the caller (the REST surface, later).
//
// Claims are cached per isolate by (callee, purpose, acting) with lib's cache, until 10 s before
// their exp. A claim expires no later than the seal it nests.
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

/** When the seal a claim nests expires; no limit for a claim that nests none. */
function nestedExpiry(acting: CacheActing): number {
  if (acting.kind !== "on") return Number.MAX_SAFE_INTEGER;
  const exp = sealExpiry(acting.seal);
  if (exp === undefined)
    throw new HttpError({
      status: 500,
      type: "claims-invalid",
      message: "auth answered a seal api can't read",
    });
  return exp;
}

/** The claim's subject, by how it acts. */
function subjectOf(purpose: string, acting: CacheActing) {
  switch (acting.kind) {
    case "on":
      return { kind: "service", purpose, on: acting.seal } as const;
    case "for":
      return { kind: "service", purpose, for: acting.id } as const;
    case "anonymous":
      return { kind: "service", purpose, anonymous: true } as const;
  }
}

/** At most this many claims per isolate; past it the least recently used goes. */
const SERVICE_CACHE_MAX = 1000;

const cache = createCache(SERVICE_CACHE_MAX);

/** One claim to sign: to whom, why, acting for whom, for which request. */
interface ServiceClaimRef {
  readonly callee: IssuerName;
  readonly purpose: string;
  readonly acting: CacheActing;
  /** The request's id, for the callee's logs. */
  readonly rid: string;
}

/** S(api, ref.purpose) acting as ref.acting for ref.callee: cached, or signed with `serviceKeys` (SERVICE_KEYS). */
async function serviceClaim(
  serviceKeys: string,
  ref: ServiceClaimRef,
  now: number,
): Promise<string> {
  const key = await serviceCacheKey(ref);
  const cached = getCached(cache, key, now);
  if (cached !== undefined) return cached;
  const exp = Math.min(now + CLAIMS_MS, nestedExpiry(ref.acting));
  const signingKey = await importSigningKey(serviceKeys, {
    iss: "api",
    ring: "service",
  });
  const token = await signClaims(
    signingKey,
    {
      sub: subjectOf(ref.purpose, ref.acting),
      aud: [ref.callee],
      exp,
      rid: ref.rid,
    },
    now,
  );
  putCached(cache, key, { token, exp }, now);
  return token;
}

export type { ServiceClaimRef };
export { serviceClaim };
