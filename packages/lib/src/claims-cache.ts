// The claims caches (system-design.md, "Claims on a call"): per isolate, bounded in size, and each
// entry good until CACHE_MARGIN_MS before its claim's `exp`, so what a cache hands out still has
// that long to cross a call and be opened.
// - A front caches the principal seal auth answered for a credential, keyed by the credential's
//   sha256 (sealCacheKey), so a burst of requests (git's info/refs, ls-refs, fetch) costs one auth
//   call. A revoked token still works until its cached seal goes, within the seal's 60 s.
// - A caller caches the service claims it signed, keyed by (callee, purpose, who it acts for:
//   the seal's sha256, anonymous or the id) (serviceCacheKey), so a page's calls to one Worker
//   sign once.
// Only identity is cached, never a verdict: authority is read from the callee's rows on every call.
//
// Pure: a Map and the clock each call passes in, so a test steps time without waiting. The
// isolate's module scope holds one cache per use; nothing here is global.
import { b64url } from "./bytes.ts";
import type { IssuerName } from "./claims.ts";

/** How long before a claim's `exp` the caches stop handing it out, ms. */
const CACHE_MARGIN_MS = 10_000;

/** A cached claim: the token, and the `exp` it carries. */
interface ClaimsCacheEntry {
  readonly token: string;
  readonly exp: number;
}

/** A bounded cache of claims by key, oldest use first. */
interface ClaimsCache {
  /** The most entries it holds; past that, the least recently used goes. */
  readonly max: number;
  /** Map order is use order: a hit moves its entry to the end. */
  readonly entries: Map<string, ClaimsCacheEntry>;
}

/** Who a service claim acts for, as its cache key names it. */
type ClaimsCacheActing =
  | { readonly kind: "on"; readonly seal: string }
  | { readonly kind: "anonymous" }
  | { readonly kind: "for"; readonly id: number };

/** What a caller's service claim is cached by. */
interface ClaimsServiceCacheRef {
  readonly callee: IssuerName;
  readonly purpose: string;
  readonly acting: ClaimsCacheActing;
}

/** A new cache of at most `max` entries (at least 1). */
function createCache(max: number): ClaimsCache {
  if (!Number.isSafeInteger(max) || max < 1)
    throw new Error("a claims cache holds at least 1 entry");
  return { max, entries: new Map() };
}

/** Whether `entry` may still be handed out at `now`. */
function isFresh(entry: ClaimsCacheEntry, now: number): boolean {
  return now < entry.exp - CACHE_MARGIN_MS;
}

/** The claim cached under `key`, if it's still good at `now`. A stale one goes. */
function getCached(
  cache: ClaimsCache,
  key: string,
  now: number,
): string | undefined {
  const entry = cache.entries.get(key);
  if (entry === undefined) return undefined;
  cache.entries.delete(key);
  if (!isFresh(entry, now)) return undefined;
  cache.entries.set(key, entry);
  return entry.token;
}

/**
 * Cache `token`, whose claim expires at `exp`, under `key`. One that is already within the margin at
 * `now` isn't kept. When full, stale entries go first, then the least recently used.
 */
function putCached(
  cache: ClaimsCache,
  key: string,
  entry: ClaimsCacheEntry,
  now: number,
): void {
  cache.entries.delete(key);
  if (!isFresh(entry, now)) return;
  if (cache.entries.size >= cache.max)
    for (const [old, cached] of cache.entries)
      if (!isFresh(cached, now)) cache.entries.delete(old);
  while (cache.entries.size >= cache.max) {
    const oldest = cache.entries.keys().next();
    if (oldest.done === true) break;
    cache.entries.delete(oldest.value);
  }
  cache.entries.set(key, entry);
}

const encoder = new TextEncoder();

/** b64url of the SHA-256 of `text`'s UTF-8: a key that holds no credential and is a fixed size. */
async function sha256(text: string): Promise<string> {
  return b64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))),
  );
}

/**
 * A credential's hash as auth keeps it (SHA-256, hex): what a front sends auth's POST /rate/charge
 * so auth can tell the credential still stands, without the credential itself travelling again.
 */
async function credentialHash(credential: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(credential),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/** A front's key for the seal of `credential` (a raw token, or a session cookie's value). */
async function sealCacheKey(credential: string): Promise<string> {
  return "seal:" + (await sha256(credential));
}

/**
 * Drop the seal cached for `credential`, so the next request verifies it with auth afresh: what a
 * front does when a Domain answers 401 `grant-stale` (claims.ts checkGrantVersion), before retrying
 * that request once. True when there was one to drop.
 */
async function forget(
  cache: ClaimsCache,
  credential: string,
): Promise<boolean> {
  return cache.entries.delete(await sealCacheKey(credential));
}

/** A caller's key for its service claim to `ref.callee` for `ref.purpose`, acting as `ref.acting` says. */
async function serviceCacheKey(ref: ClaimsServiceCacheRef): Promise<string> {
  const acting =
    ref.acting.kind === "on"
      ? "on:" + (await sha256(ref.acting.seal))
      : ref.acting.kind === "for"
        ? "for:" + String(ref.acting.id)
        : "anonymous";
  // A purpose is a name without "\n" (claims.ts CLAIMS_PURPOSE), so the parts can't run together.
  return ["service", ref.callee, ref.purpose, acting].join("\n");
}

export type {
  ClaimsCache as Cache,
  ClaimsCacheActing as CacheActing,
  ClaimsCacheEntry as CacheEntry,
  ClaimsServiceCacheRef as ServiceCacheRef,
};
export {
  CACHE_MARGIN_MS,
  createCache,
  forget,
  getCached,
  putCached,
  credentialHash,
  sealCacheKey,
  serviceCacheKey,
};
