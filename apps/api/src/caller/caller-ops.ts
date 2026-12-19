// Authenticating a request, once (program design/api.md; system-design.md "Claims on a call"):
// - a bearer with a cached seal is charged to its own bucket and opened from the cache;
// - any other is charged to its address's verify bucket first (shed.ts chargeVerify: anonymous
//   requests don't drain it, so agents behind one NAT or CI box still verify), then verified at auth's
//   `POST /service/credentials/verify` with S(api, verify), and its seal cached until 10 s before
//   its exp (lib's claims-cache), keyed by the credential's sha256;
// - a cached seal auth answers 401 `grant-stale` (its agent's grant changed since) is forgotten, and
//   the credential verified once more, so the request goes on with what the agent may do now.
// The cache holds identity only. A revoked credential still works until its seal goes, within the
// seal's 60 s, as system-design.md accepts.
import type { Verified } from "@githost/auth/credential";
import { endedAgentMessage } from "@githost/auth/credential";
import { verifyCredential } from "@githost/auth/service-client";
import {
  createCache,
  forget,
  credentialHash,
  getCached,
  putCached,
  sealCacheKey,
  type Cache,
} from "@githost/lib/claims-cache";
import {
  importIssuerKeys,
  openClaims,
  sealExpiry,
  sealKid,
  type Principal,
} from "@githost/lib/claims";
import { statusOf } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import type { Meter, State as RateState } from "@githost/lib/ratelimit";
import { chargeLate, chargeRate } from "@githost/auth/ratelimit-client";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";
import {
  MAX_CREDENTIAL_LENGTH,
  ANON_PERIOD_S,
  VERIFY_PERIOD_S,
  CREDENTIAL_PERIOD_S,
  chargeVerify,
  chargeCredential,
} from "@githost/lib/shed";
import { VERIFY_AUD, type CallerOutcome } from "./caller.ts";

/** Seals per isolate; past it the least recently used goes. */
const SEAL_CACHE_MAX = 10_000;

const sealCache: Cache = createCache(SEAL_CACHE_MAX);

/** What authenticating needs besides the credential: the request's address, id, meter and clock. */
interface CallerRequest {
  /** CF-Connecting-IP. */
  readonly ip: string | null;
  readonly rid: string;
  /** What auth charges the account for this request; null charges nothing. */
  readonly meter: Meter | null;
  readonly now: number;
}

const BAD_CREDENTIALS = "Bad credentials";
const REFUSED: CallerOutcome = { kind: "refused", message: BAD_CREDENTIALS };

/** `seal`'s principal, opened at api (its aud names api); undefined when it doesn't open as one. */
async function principalOf(
  env: Bindings,
  seal: string,
  now: number,
): Promise<Principal | undefined> {
  const opened = await openedPrincipal(env, seal, now);
  return typeof opened === "string" ? undefined : opened;
}

/** `seal` opened at api as a principal's, or why not: the refusal's type and message (a 401). */
async function openedPrincipal(
  env: Bindings,
  seal: string,
  now: number,
): Promise<Principal | string> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  try {
    const opened = await openClaims(seal, { keys, self: "api", now });
    const { claims } = opened;
    return opened.iss === "auth" &&
      (claims.kind === "user" ||
        claims.kind === "agent" ||
        claims.kind === "connector")
      ? claims
      : claims.kind + " claims from " + opened.iss;
  } catch (error) {
    if (error instanceof HttpError && error.status === 401)
      return (error.type ?? "refused") + ": " + error.message;
    throw error;
  }
}

/** Seconds a refused verify says to wait: its own retryAfter, or a minute. */
function retryOf(verified: Verified): number {
  const after = verified.rate?.retryAfter ?? 0;
  return after > 0 ? after : ANON_PERIOD_S;
}

/** Ask auth who `credential` is, and cache the seal it answers. One subrequest. */
async function verify(
  env: Bindings,
  credential: string,
  sealKey: string,
  req: CallerRequest,
): Promise<CallerOutcome> {
  if (credential.length > MAX_CREDENTIAL_LENGTH) return REFUSED;
  const token = await serviceClaim(
    env.SERVICE_KEYS,
    {
      callee: "auth",
      purpose: "verify",
      acting: { kind: "anonymous" },
      rid: req.rid,
    },
    req.now,
  );
  let verified: Verified;
  try {
    verified = await verifyCredential(
      { AuthService: env.AuthService, token },
      { credential, aud: VERIFY_AUD, rid: req.rid, meter: req.meter },
    );
  } catch (error) {
    const status = statusOf(error);
    if (status === 401)
      return {
        kind: "refused",
        message: endedAgentMessage(error) ?? BAD_CREDENTIALS,
      };
    if (status === 429) return { kind: "limited", retryAfter: ANON_PERIOD_S };
    throw error;
  }
  if (verified.seal === null)
    return verified.rate !== null && verified.rate.refused !== null
      ? { kind: "over", rate: verified.rate, principal: undefined }
      : { kind: "limited", retryAfter: retryOf(verified) };
  const principal = await openedPrincipal(env, verified.seal, req.now);
  const exp = sealExpiry(verified.seal);
  // Saying why (the refusal, and the seal's kid) is what tells a deploy's skew from a key missing
  // from this Worker's list.
  if (typeof principal === "string" || exp === undefined)
    throw new HttpError({
      status: 500,
      type: "claims-invalid",
      message:
        "auth answered a seal api can't open (" +
        (typeof principal === "string" ? principal : "no exp") +
        "; kid " +
        String(sealKid(verified.seal)) +
        ")",
    });
  putCached(sealCache, sealKey, { token: verified.seal, exp }, req.now);
  return {
    kind: "caller",
    caller: { sealKey, seal: verified.seal, principal, rate: verified.rate },
  };
}

/**
 * Charge a request served on a cached seal to its account, as verify charged the first (auth's
 * POST /rate/charge, one subrequest): main charged every request, so the limits and an owner's caps
 * hold however warm the cache is. Null when nothing is metered.
 */
async function charge(
  env: Bindings,
  seal: string,
  accountId: number,
  credential: string,
  req: CallerRequest,
): Promise<RateState | null> {
  if (req.meter === null) return null;
  const token = await serviceClaim(
    env.SERVICE_KEYS,
    {
      callee: "auth",
      purpose: "rate",
      acting: { kind: "on", seal },
      rid: req.rid,
    },
    req.now,
  );
  return await chargeRate(
    { AccountDomain: env.AccountDomain, token },
    { accountId },
    req.meter,
    await credentialHash(credential),
  );
}

/**
 * Charge `principal`'s account, and the token it used, one request of the core bucket whose cost
 * was known only at its end (a conditional one that didn't answer 304): auth's POST /rate/late, one
 * subrequest.
 */
async function chargeAfter(
  env: Bindings,
  principal: Principal,
  rid: string,
): Promise<void> {
  const token = await serviceClaim(
    env.SERVICE_KEYS,
    {
      callee: "auth",
      purpose: "rate",
      acting: { kind: "for", id: principal.id },
      rid,
    },
    Date.now(),
  );
  await chargeLate(
    { AccountDomain: env.AccountDomain, token },
    { accountId: principal.id },
    { tokenId: principal.token?.id ?? null, resource: "core", cost: 1 },
  );
}

/** A 401 that says the seal's grant version is older than the agent's grant, not that the credential is bad. */
const isGrantStale = (error: unknown): boolean =>
  error instanceof HttpError &&
  error.status === 401 &&
  error.type === "grant-stale";

/**
 * Who presents `credential`: from the seal cache, charged to the credential's bucket; or, charged
 * to the address first, from auth. Each await is a limiter, auth or crypto: none touches state but
 * the per-isolate caches, which hold only what any request could put there.
 */
async function authenticate(
  env: Bindings,
  credential: string,
  req: CallerRequest,
): Promise<CallerOutcome> {
  const sealKey = await sealCacheKey(credential);
  const cached = getCached(sealCache, sealKey, req.now);
  if (cached !== undefined) {
    if (!(await chargeCredential(env.CredentialLimiter, sealKey)))
      return { kind: "limited", retryAfter: CREDENTIAL_PERIOD_S };
    const principal = await principalOf(env, cached, req.now);
    if (principal !== undefined) {
      // auth refuses a credential that no longer stands (revoked, expired): it stops on its
      // next request, as main's did, however long its seal is cached.
      let rate: RateState | null;
      try {
        rate = await charge(env, cached, principal.id, credential, req);
      } catch (error) {
        if (statusOf(error) !== 401) throw error;
        await forget(sealCache, credential);
        // Its agent's grant changed since it was sealed, and the credential may well stand: auth
        // says, with a fresh seal. It verified within the minute, so no charge to the address.
        if (isGrantStale(error))
          return await verify(env, credential, sealKey, req);
        return REFUSED;
      }
      if (rate !== null && rate.refused !== null)
        return { kind: "over", rate, principal };
      return {
        kind: "caller",
        caller: { sealKey, seal: cached, principal, rate },
      };
    }
    // A cached seal that no longer opens (a key rotated away): verify afresh, as a miss.
    await forget(sealCache, credential);
  }
  if (!(await chargeVerify(env.VerifyLimiter, req.ip)))
    return { kind: "limited", retryAfter: VERIFY_PERIOD_S, verify: true };
  return await verify(env, credential, sealKey, req);
}

export type { CallerRequest };
export { authenticate, chargeAfter, principalOf };
