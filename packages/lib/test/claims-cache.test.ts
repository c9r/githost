// The claims caches (src/claims-cache.ts): good until 10 s before exp, bounded, least recently used
// out first, and keyed so that no credential is held as a key and no two callers' claims collide.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CACHE_MARGIN_MS,
  createCache,
  forget,
  getCached,
  putCached,
  sealCacheKey,
  serviceCacheKey,
} from "../src/claims-cache.ts";

const T0 = 1_800_000_000_000;
const EXP = T0 + 60_000;

void describe("a claims cache", () => {
  void it("forgets a credential's seal, so a front that got grant-stale verifies afresh", async () => {
    const cache = createCache(4);
    const key = await sealCacheKey("ghp_one");
    putCached(cache, key, { token: "v2.old.s", exp: EXP }, T0);
    putCached(
      cache,
      await sealCacheKey("ghp_two"),
      { token: "B", exp: EXP },
      T0,
    );
    assert.equal(await forget(cache, "ghp_one"), true);
    assert.equal(getCached(cache, key, T0), undefined);
    assert.equal(await forget(cache, "ghp_one"), false);
    // Only that credential's: another's seal stays.
    assert.equal(getCached(cache, await sealCacheKey("ghp_two"), T0), "B");
  });

  void it("hands a claim out until 10 s before its exp, then drops it", () => {
    const cache = createCache(4);
    putCached(cache, "a", { token: "v2.a.s", exp: EXP }, T0);
    assert.equal(CACHE_MARGIN_MS, 10_000);
    assert.equal(getCached(cache, "a", EXP - CACHE_MARGIN_MS - 1), "v2.a.s");
    assert.equal(getCached(cache, "a", EXP - CACHE_MARGIN_MS), undefined);
    // The stale one went: an earlier clock doesn't bring it back.
    assert.equal(getCached(cache, "a", T0), undefined);
    assert.equal(cache.entries.size, 0);
  });

  void it("doesn't keep a claim that's already within the margin", () => {
    const cache = createCache(4);
    putCached(cache, "a", { token: "v2.a.s", exp: T0 + CACHE_MARGIN_MS }, T0);
    assert.equal(cache.entries.size, 0);
  });

  void it("holds at most its size, dropping stale entries first, then the least recently used", () => {
    const cache = createCache(2);
    putCached(cache, "a", { token: "A", exp: EXP }, T0);
    putCached(cache, "b", { token: "B", exp: EXP }, T0);
    // A hit makes `a` the most recently used, so `b` goes for `c`.
    assert.equal(getCached(cache, "a", T0), "A");
    putCached(cache, "c", { token: "C", exp: EXP }, T0);
    assert.deepEqual([...cache.entries.keys()], ["a", "c"]);
    // A stale entry goes before any fresh one, however recently used.
    putCached(cache, "s", { token: "S", exp: T0 + CACHE_MARGIN_MS + 5 }, T0);
    assert.deepEqual([...cache.entries.keys()], ["c", "s"]);
    putCached(cache, "d", { token: "D", exp: EXP }, T0 + 10);
    assert.deepEqual([...cache.entries.keys()], ["c", "d"]);
    // Putting a key again replaces it, without growing.
    putCached(cache, "c", { token: "C2", exp: EXP }, T0);
    assert.equal(getCached(cache, "c", T0), "C2");
    assert.equal(cache.entries.size, 2);
    assert.throws(() => createCache(0));
  });
});

void describe("the cache keys", () => {
  void it("key a seal by the credential's sha256, never the credential", async () => {
    const key = await sealCacheKey("ghp_secret");
    assert.equal(key, await sealCacheKey("ghp_secret"));
    assert.notEqual(key, await sealCacheKey("ghp_secrets"));
    assert.ok(!key.includes("ghp_secret"));
    // SHA-256 of "ghp_secret", b64url, after the prefix.
    assert.match(key, /^seal:[A-Za-z0-9_-]{43}$/);
  });

  void it("key a service claim by callee, purpose and who it acts for", async () => {
    const base = { callee: "repo", purpose: "read" } as const;
    const keys = await Promise.all([
      serviceCacheKey({ ...base, acting: { kind: "on", seal: "v2.a.b" } }),
      serviceCacheKey({ ...base, acting: { kind: "on", seal: "v2.a.c" } }),
      serviceCacheKey({ ...base, acting: { kind: "anonymous" } }),
      serviceCacheKey({ ...base, acting: { kind: "for", id: 5 } }),
      serviceCacheKey({ ...base, acting: { kind: "for", id: 6 } }),
      serviceCacheKey({
        ...base,
        callee: "auth",
        acting: { kind: "anonymous" },
      }),
      serviceCacheKey({
        ...base,
        purpose: "write",
        acting: { kind: "anonymous" },
      }),
    ]);
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(!keys[0].includes("v2.a.b"));
    assert.equal(
      await serviceCacheKey({ ...base, acting: { kind: "for", id: 5 } }),
      keys[3],
    );
  });
});
