// Strangers' by-commit code reads (src/code/engine.ts): an anonymous caller's answer about a fixed
// commit comes from the Cache API the second time, reaching no engine; members, moving names,
// and anything but a 200 always reach it.
import { describe, expect, it } from "vitest";
import { Budget, budgeted, runWith } from "../src/budget";
import { codeEngine, engineCacheKey, strangerReads } from "../src/code/engine";
import type { Env } from "../src/env";
import { envWith } from "./env-with";

const C1 = "1".repeat(40);
const C2 = "2".repeat(40);

/** An ENGINE namespace that answers `status` and counts the calls that reach it. */
function fakeEngine(status = 200) {
  const calls: string[] = [];
  const ns: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(req: Request): Promise<Response> };
  } = {
    idFromName: (n) => n,
    get: (id) => ({
      fetch: async (req) => {
        calls.push(`${String(id)} ${new URL(req.url).pathname}`);
        return Response.json({ n: calls.length }, { status });
      },
    }),
  };
  const env: Env = envWith({
    EngineDomain: ns,
    ENGINE_URL: "http://engine",
    INTERNAL_SECRET: "s",
  });
  return { calls, env };
}

/** One request's engine call, as a stranger or not, with its budget. */
async function read(
  env: Env,
  anonymous: boolean,
  repo: string,
  action: string,
  payload: Record<string, unknown>,
): Promise<{ body: unknown; status: number; used: number }> {
  const b = new Budget(16, true);
  const e = budgeted(env, b, { EngineDomain: "durable-object" });
  const res = await runWith(b, () =>
    strangerReads(anonymous, () =>
      codeEngine(e, repo, action, ["p1"], payload),
    ),
  );
  return { body: await res.json(), status: res.status, used: b.used };
}

/** Until the miss's put (run after the answer) has landed. */
async function stored(
  repo: string,
  action: string,
  payload: Record<string, unknown>,
) {
  const key = engineCacheKey(repo, action, payload);
  if (key === null) throw new Error("not a by-commit call");
  const cache = await caches.open("engine");
  for (let i = 0; i < 50; i++) {
    if ((await cache.match(key)) !== undefined) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("the miss never stored its answer");
}

describe("the engine cache", () => {
  it("answers a stranger's second read of a commit without the engine: a miss is 3 subrequests, a hit 1", async () => {
    const { calls, env } = fakeEngine();
    const payload = { commit: C1, path: "src" };
    const miss = await read(env, true, "r7001", "tree", payload);
    expect(miss).toEqual({ body: { n: 1 }, status: 200, used: 3 });
    await stored("r7001", "tree", payload);
    const hit = await read(env, true, "r7001", "tree", {
      path: "src",
      commit: C1,
    });
    expect(hit).toEqual({ body: { n: 1 }, status: 200, used: 1 });
    expect(calls).toEqual(["r7001 /engine/code/tree"]);
  });

  it("keys by repository, action and the whole payload but packs", async () => {
    expect(engineCacheKey("r1", "tree", { commit: C1, path: "a" })).not.toBe(
      engineCacheKey("r2", "tree", { commit: C1, path: "a" }),
    );
    expect(engineCacheKey("r1", "tree", { commit: C1, path: "a" })).not.toBe(
      engineCacheKey("r1", "tree", { commit: C1, path: "b" }),
    );
    expect(engineCacheKey("r1", "tree", { commit: C1 })).not.toBe(
      engineCacheKey("r1", "blob", { commit: C1 }),
    );
    expect(engineCacheKey("r1", "readme", { commit: C1, links: "x" })).not.toBe(
      engineCacheKey("r1", "readme", { commit: C1, links: "y" }),
    );
    expect(engineCacheKey("r1", "tree", { commit: C1, packs: ["a"] })).toBe(
      engineCacheKey("r1", "tree", { commit: C1, packs: ["b"] }),
    );
  });

  it("never caches a name that moves, an abbreviated id, a ref-reading action or a forced archive", () => {
    expect(engineCacheKey("r1", "tree", { commit: "main" })).toBeNull();
    expect(engineCacheKey("r1", "tree", { commit: C1.slice(0, 7) })).toBeNull();
    expect(
      engineCacheKey("r1", "compare", { base: C1, head: "main" }),
    ).toBeNull();
    expect(engineCacheKey("r1", "log", { start: [C1, "dev"] })).toBeNull();
    expect(engineCacheKey("r1", "tree", { path: "a" })).toBeNull();
    expect(engineCacheKey("r1", "branches", { commit: C1 })).toBeNull();
    expect(engineCacheKey("r1", "record", { commit: C1 })).toBeNull();
    expect(engineCacheKey("r1", "workflows", { commit: C1 })).toBeNull();
    expect(
      engineCacheKey("r1", "archive", { commit: C1, force: true }),
    ).toBeNull();
    expect(
      engineCacheKey("r1", "compare", { base: C1, head: C2 }),
    ).not.toBeNull();
    expect(
      engineCacheKey("r1", "log", { start: [C1], cursor: "x" }),
    ).not.toBeNull();
    // blob's `head` is how many bytes, not a commit.
    expect(
      engineCacheKey("r1", "blob", { commit: C1, path: "a", head: 1025 }),
    ).not.toBeNull();
    expect(
      engineCacheKey("r1", "blob", { commit: C1, path: "a", head: 1025 }),
    ).not.toBe(engineCacheKey("r1", "blob", { commit: C1, path: "a" }));
  });

  it("a member's read reaches the engine every time and costs what it did", async () => {
    const { calls, env } = fakeEngine();
    const payload = { commit: C1, path: "" };
    const a = await read(env, false, "r7002", "tree", payload);
    const b = await read(env, false, "r7002", "tree", payload);
    expect([a.used, b.used]).toEqual([1, 1]);
    expect(calls).toHaveLength(2);
    // Nor did it fill the cache for strangers.
    const key = engineCacheKey("r7002", "tree", payload);
    expect(key).not.toBeNull();
    expect(
      await (await caches.open("engine")).match(key ?? ""),
    ).toBeUndefined();
  });

  it("never keeps an answer but a 200 (a timeout or a pack not yet there can be 200 next time)", async () => {
    for (const status of [404, 422, 500]) {
      const { calls, env } = fakeEngine(status);
      const repo = `r71${status}`;
      const payload = { base: C1, head: C2 };
      const a = await read(env, true, repo, "compare", payload);
      await new Promise((r) => setTimeout(r, 50));
      const b = await read(env, true, repo, "compare", payload);
      expect([a.status, b.status, a.used, b.used]).toEqual([
        status,
        status,
        2,
        2,
      ]);
      expect(calls).toHaveLength(2);
    }
  });
});
