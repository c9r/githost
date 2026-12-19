// The code cache alone (code-cache.ts), on a KV fake: what it keeps, what it never keeps, and that
// a KV failure only costs the engine's call.
import { describe, expect, it } from "vitest";
import {
  MAX_VALUE,
  TTL_S,
  cachedRead,
  keyOf,
  type CodeCacheKv,
} from "../src/code/code-cache.ts";
import type * as Engine from "../src/repo/engine-port.ts";

/** A KV of strings, counting its calls; `failing` throws on every call. */
function kv(failing = false) {
  const values = new Map<string, string>();
  const puts: { key: string; ttl: number }[] = [];
  const store: CodeCacheKv = {
    get(key) {
      if (failing) return Promise.reject(new Error("kv down"));
      const v = values.get(key);
      return Promise.resolve(v === undefined ? null : JSON.parse(v));
    },
    put(key, value, options) {
      if (failing) return Promise.reject(new Error("kv down"));
      values.set(key, value);
      puts.push({ key, ttl: options.expirationTtl });
      return Promise.resolve();
    },
  };
  return { store, values, puts };
}

const SCOPE = { repoId: 7, epoch: 0 };
const PARAMS = { commit: "a".repeat(40), path: "" };

/** An engine that answers `answer`, counting its calls. */
function engine<T>(answer: Engine.Answer<T>) {
  const asked = { n: 0 };
  return {
    asked,
    ask: () => {
      asked.n++;
      return Promise.resolve(answer);
    },
  };
}

describe("code cache", () => {
  it("keeps an answer, a JSON null too, for a day, and answers it without the engine", async () => {
    const k = kv();
    const e = engine({ ok: true, value: null });
    expect(await cachedRead(k.store, SCOPE, "readme", PARAMS, e.ask)).toEqual({
      ok: true,
      value: null,
    });
    expect(await cachedRead(k.store, SCOPE, "readme", PARAMS, e.ask)).toEqual({
      ok: true,
      value: null,
    });
    expect(e.asked.n).toBe(1);
    expect(k.puts.map((p) => p.ttl)).toEqual([TTL_S]);
  });

  it("keys by repository, epoch, action and params: any of them changed is another read", async () => {
    const base = await keyOf(SCOPE, "tree", PARAMS);
    expect(base).toMatch(/^code\/7\/0\/tree\/v\d+\/[0-9a-f]{64}$/);
    const others = await Promise.all([
      keyOf({ repoId: 8, epoch: 0 }, "tree", PARAMS),
      keyOf({ repoId: 7, epoch: 1 }, "tree", PARAMS),
      keyOf(SCOPE, "log", PARAMS),
      keyOf(SCOPE, "tree", { ...PARAMS, path: "src" }),
    ]);
    expect(new Set([base, ...others]).size).toBe(5);
  });

  it("never keeps a refusal or an answer past MAX_VALUE", async () => {
    const k = kv();
    const refused = engine<unknown>({
      ok: false,
      status: 404,
      message: "unknown commit",
    });
    await cachedRead(k.store, SCOPE, "commit", PARAMS, refused.ask);
    await cachedRead(k.store, SCOPE, "commit", PARAMS, refused.ask);
    expect(refused.asked.n).toBe(2);
    const big = engine({ ok: true, value: "x".repeat(MAX_VALUE) });
    await cachedRead(k.store, SCOPE, "blame", PARAMS, big.ask);
    expect(k.values.size).toBe(0);
  });

  it("passes on an answer whose highlighting was late without keeping it, and keeps the next", async () => {
    const k = kv();
    const late = engine({ ok: true, value: { oid: "c", hlLate: true } });
    const whole = engine({ ok: true, value: { oid: "c", hl: [1] } });
    const read = (ask: typeof late.ask | typeof whole.ask) =>
      cachedRead<unknown>(k.store, SCOPE, "commit", PARAMS, ask);
    expect(await read(late.ask)).toEqual({ ok: true, value: { oid: "c" } });
    expect(k.values.size).toBe(0);
    expect(await read(whole.ask)).toEqual({
      ok: true,
      value: { oid: "c", hl: [1] },
    });
    expect(await read(late.ask)).toEqual({
      ok: true,
      value: { oid: "c", hl: [1] },
    });
    expect([late.asked.n, whole.asked.n]).toEqual([1, 1]);
  });

  it("asks the engine when KV fails, and answers it", async () => {
    const e = engine({ ok: true, value: { total: 0 } });
    expect(
      await cachedRead(kv(true).store, SCOPE, "tree", PARAMS, e.ask),
    ).toEqual({ ok: true, value: { total: 0 } });
    expect(e.asked.n).toBe(1);
  });
});
