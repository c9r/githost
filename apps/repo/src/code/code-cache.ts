// The code reads' content-addressed cache (system-design.md, "Read caches kept by the owning DO"):
// the engine's JSON answer to one read, keyed by what makes it what it is, so a repository's hot
// reads stop reaching its engine Container.
//
// - Immutable by construction: the engine's params are oids (refs are resolved before the call),
//   and objects never change. Nothing keeps a value current, so a write-through on a miss is all.
// - The key carries the repository's id, never a name, so another repository (one renamed into
//   this name, a fork) never reads this one's values; and its pack epoch, which a repack's swap
//   moves (PacksSql.bumpCacheEpoch): content a rewrite left unreachable is gone from storage after
//   the next repack, and from this cache with it.
// - The gate is the caller's: the Repo DO decides who may read before any call here. A value is
//   never a capability.
// - Only an answer is kept, never a refusal or a failure (an oid missing now may arrive with the
//   next push), and never one past MAX_VALUE: those ask the engine each time.
// - Nor an answer the engine says will be fuller next time (`hlLate`: a diff whose highlighting ran
//   out of its second, crates/engine code.rs DiffHl). Kept, its first reader's plain lines would be
//   everyone's for a day. The flag is for this file alone: it's taken out before anyone reads it.
// - A KV failure is a miss, never the read's failure: the cache only saves the engine its work.
//
// Subrequests: one get; on a miss, the engine's call and one put. A blob's bytes (≤ MAX_VALUE) are
// kept the same way by RepoService, under `blob/`, after the Repo DO's plan has decided the read.
import type * as Engine from "../repo/engine-port.ts";

/** What the cache needs of KV: a JSON get and a put with an expiry (a KVNamespace is one). */
interface CodeCacheKv {
  get(key: string, type: "json"): Promise<unknown>;
  put(
    key: string,
    value: string,
    options: { expirationTtl: number },
  ): Promise<void>;
}

/** Where one repository's reads are kept: its id, and its pack epoch now. */
interface CacheScope {
  readonly repoId: number;
  readonly epoch: number;
}

/**
 * The engine's code answers' version. Bump it with any change to what the engine answers for the
 * same params (a field, a renderer, a highlighter): values under the old one are never read again.
 * A missed bump heals in TTL_S, the most a value lives.
 */
const CODE_CACHE_VERSION = 1;
/** A value's life: a day, so a forgotten bump or a stale epoch can't outlive it. */
const TTL_S = 86_400;
/** The largest answer kept (KV allows 25 MiB; the hot reads are far smaller). */
const MAX_VALUE = 1024 * 1024;

const hex = (b: ArrayBuffer): string =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/** The key of one read: repository, epoch, action, version, and the params' digest. */
async function keyOf(
  scope: CacheScope,
  action: string,
  params: Engine.Params,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(params)),
  );
  return [
    "code",
    String(scope.repoId),
    String(scope.epoch),
    action,
    "v" + String(CODE_CACHE_VERSION),
    hex(digest),
  ].join("/");
}

/** A stored answer: `{a: value}`, so a JSON null the engine answered is a hit, not a miss. */
function storedValue(v: unknown): { readonly hit: unknown } | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) && "a" in v
    ? { hit: v.a }
    : undefined;
}

/** The engine's answer without its `hlLate`, and whether it said it: one not to keep. */
function settled<T>(value: T): { readonly value: T; readonly late: boolean } {
  if (typeof value !== "object" || value === null || !("hlLate" in value))
    return { value, late: false };
  const { hlLate, ...rest } = value;
  // What's left is the answer as its caller types it: no action's type has the flag.
  return { value: rest as T, late: hlLate === true };
}

/**
 * The engine's answer to `action` with `params`, from the cache when it holds it, else from
 * `ask` (the engine), kept when it's an answer of at most MAX_VALUE.
 */
async function cachedRead<T>(
  kv: CodeCacheKv,
  scope: CacheScope,
  action: string,
  params: Engine.Params,
  ask: () => Promise<Engine.Answer<T>>,
): Promise<Engine.Answer<T>> {
  const key = await keyOf(scope, action, params);
  let stored: unknown = null;
  try {
    stored = await kv.get(key, "json");
  } catch (error) {
    console.error("code cache: get failed, asking the engine", error);
  }
  const held = storedValue(stored);
  // The engine's JSON as it answered it, kept whole: typed as the caller types the engine's
  // (ports.ts engineAnswer), unchecked here.
  if (held !== undefined) return { ok: true, value: held.hit as T };
  const asked = await ask();
  if (!asked.ok) return asked;
  const { value, late } = settled(asked.value);
  const answer = { ...asked, value };
  if (late) return answer;
  const body = JSON.stringify({ a: value });
  if (new TextEncoder().encode(body).length <= MAX_VALUE)
    try {
      await kv.put(key, body, { expirationTtl: TTL_S });
    } catch (error) {
      console.error("code cache: put failed", error);
    }
  return answer;
}

// ---- blob bytes (RepoService, after the Repo DO's plan) ----

/** What the blob cache needs of KV: bytes with their headers' facts (a KVNamespace is one). */
interface BlobCacheKv {
  getWithMetadata(
    key: string,
    type: "arrayBuffer",
  ): Promise<{ value: ArrayBuffer | null; metadata: unknown }>;
  put(
    key: string,
    value: ArrayBuffer,
    options: { expirationTtl: number; metadata: BlobFacts },
  ): Promise<void>;
}

/** What a blob's answer says beside its bytes: its status, type and oid. */
interface BlobFacts {
  readonly status: number;
  readonly type: string;
  readonly oid: string;
  /**
   * The blob's whole size, as the engine's `x-githost-size` says it: not the bytes kept, which a
   * `head` read cuts short and base64 lengthens. Null where an entry kept before it is read.
   */
  readonly size: number | null;
}

/** A blob read's key: as a JSON read's, under `blob/`. */
async function blobKeyOf(
  scope: CacheScope,
  params: Engine.Params,
): Promise<string> {
  return "blob" + (await keyOf(scope, "blob", params)).slice("code".length);
}

function factsOf(v: unknown): BlobFacts | undefined {
  return typeof v === "object" &&
    v !== null &&
    "status" in v &&
    typeof v.status === "number" &&
    "type" in v &&
    typeof v.type === "string" &&
    "oid" in v &&
    typeof v.oid === "string"
    ? {
        status: v.status,
        type: v.type,
        oid: v.oid,
        size: "size" in v && typeof v.size === "number" ? v.size : null,
      }
    : undefined;
}

/** A kept blob, or null (a miss, or KV failing: either way the engine is asked). */
async function getBlob(
  kv: BlobCacheKv,
  key: string,
): Promise<{ readonly bytes: ArrayBuffer; readonly facts: BlobFacts } | null> {
  try {
    const { value, metadata } = await kv.getWithMetadata(key, "arrayBuffer");
    const facts = factsOf(metadata);
    return value === null || facts === undefined
      ? null
      : { bytes: value, facts };
  } catch (error) {
    console.error("blob cache: get failed, asking the engine", error);
    return null;
  }
}

/** Keep a blob's bytes (at most MAX_VALUE); a KV failure only costs the next read the engine. */
async function putBlob(
  kv: BlobCacheKv,
  key: string,
  bytes: ArrayBuffer,
  facts: BlobFacts,
): Promise<void> {
  if (bytes.byteLength > MAX_VALUE) return;
  try {
    await kv.put(key, bytes, { expirationTtl: TTL_S, metadata: facts });
  } catch (error) {
    console.error("blob cache: put failed", error);
  }
}

export type { BlobCacheKv, BlobFacts, CacheScope, CodeCacheKv };
export {
  CODE_CACHE_VERSION,
  MAX_VALUE,
  TTL_S,
  blobKeyOf,
  cachedRead,
  getBlob,
  keyOf,
  putBlob,
};
