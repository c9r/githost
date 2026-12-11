// The search commit walk (#102, src/search/consumer.ts walkCommits, Search.addCommitPage): a walk
// resumes from its frontier, so each queue invocation walks at most LOG_PAGES pages whatever the
// history's depth, its subrequests stay fixed, and indexing N commits walks ~N commits in total
// (the walk before it restarted at the tip and paged with `after=`, O(N²): 421k of 1M at the
// scale line's depth shape). A synthetic engine stands in for `log` over a generated history
// with merges and counts what each call walks; the Search DO is the real one.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { LOG_PAGE, LOG_PAGES, walkCommits } from "../src/search/consumer";
import type { EngineCommit } from "../src/search/meta";
import type { SearchEnv } from "../src/search/seam";

interface Node {
  parents: string[];
  t: number;
}
const hex = (n: number, p = "") => p + n.toString(16).padStart(40 - p.length, "0");

/**
 * A history of `n` main-line commits; every 97th (after the first 100) merges a 3-commit side
 * branch forked 20 commits back. `extend` grows it, so a push can be appended.
 */
function history() {
  const g = new Map<string, Node>();
  let n = 0;
  const extend = (k: number, base: string | null = n ? hex(n - 1) : null, prefix = "") => {
    let prev = base;
    let last = "";
    for (let j = 0; j < k; j++, n++) {
      const id = hex(n, prefix);
      const parents = prev ? [prev] : [];
      if (!prefix && n > 100 && n % 97 === 0) {
        let s = hex(n - 20);
        for (let m = 0; m < 3; m++) {
          const sid = hex(n * 4 + m, "e");
          g.set(sid, { parents: [s], t: (n - 20) * 10 + m + 1 });
          s = sid;
        }
        parents.push(s);
      }
      g.set(id, { parents, t: n * 10 });
      prev = last = id;
    }
    return last;
  };
  return { g, extend };
}

/** Engine `log`: newest first by commit time from `start`, at most `limit`; counts what it walks. */
function engine(g: Map<string, Node>, calls: number[]) {
  return async (req: Request) => {
    const { start, limit } = (await req.json()) as { start: string[]; limit: number };
    const heap = [...new Set(start)];
    const seen = new Set(heap);
    const out: EngineCommit[] = [];
    while (heap.length && out.length < limit) {
      let bi = 0;
      for (let i = 1; i < heap.length; i++) if (g.get(heap[i])!.t > g.get(heap[bi])!.t) bi = i;
      const id = heap.splice(bi, 1)[0];
      const c = g.get(id)!;
      const sig = { name: "a", email: "a@x.invalid", at: c.t * 1000 };
      out.push({ oid: id, parents: c.parents, author: sig, committer: sig, message: `commit ${id.slice(-6)}` } as EngineCommit);
      for (const p of c.parents) if (!seen.has(p)) (seen.add(p), heap.push(p));
    }
    calls.push(out.length);
    return Response.json(out);
  };
}

/** A queue-driven run of the walk: fake Repo DO (the tip), counting engine and queue, real Search DO. */
function harness(repo: string, g: Map<string, Node>) {
  const calls: number[] = [];
  const queue: string[] = [];
  let tip = "";
  let used = 0;
  const count = <T extends object>(o: T): T =>
    new Proxy(o, { get: (t, k) => (typeof Reflect.get(t, k) === "function" && k !== "then" ? (...a: unknown[]) => (used++, (t as Record<PropertyKey, (...x: unknown[]) => unknown>)[k](...a)) : Reflect.get(t, k)) });
  const real = env as unknown as SearchEnv;
  const e = {
    ...real,
    ENGINE_URL: "http://engine",
    INTERNAL_SECRET: "s",
    SEARCH: { idFromName: (n: string) => real.SEARCH.idFromName(n), get: (id: DurableObjectId) => count(real.SEARCH.get(id)) },
    REPO: { idFromName: () => ({}), get: () => count({ stateFor: async () => ({ head: "refs/heads/main", refs: [{ name: "refs/heads/main", oid: tip }], packs: [], key: repo }) }) },
    ENGINE: { idFromName: () => ({}), get: () => count({ fetch: engine(g, calls) }) },
    SEARCH_INDEX: count({ send: async () => void queue.push(repo) }),
  } as unknown as SearchEnv;
  const stub = real.SEARCH.get(real.SEARCH.idFromName("search"));
  return {
    calls, queue,
    setTip: (t: string) => ((tip = t), queue.push(repo)),
    /** One invocation; returns its subrequests. */
    step: async () => { used = 0; queue.shift(); await walkCommits(e, repo); return used; },
    walk: () => stub.commitWalk(repo),
    indexed: () => runInDurableObject(stub, (_i, st) => st.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM commits WHERE repo = ?", repo).one().n),
    has: (oid: string) => runInDurableObject(stub, (_i, st) => st.storage.sql.exec("SELECT 1 FROM commits WHERE repo = ? AND sha = ?", repo, oid).toArray().length > 0),
    raw: (sql: string, ...a: unknown[]) => runInDurableObject(stub, (_i, st) => void st.storage.sql.exec(sql, ...a)),
  };
}

describe("search commit walk (#102)", () => {
  it("indexes 100k commits with merges in linear work: one page per step, fixed subrequests, pushes mid-walk", { timeout: 600_000 }, async () => {
    const N = Number(import.meta.env.VITE_WALK_N ?? 100_000), PUSHES = 10;
    const { g, extend } = history();
    const h = harness("walk-linear", g);
    h.setTip(extend(N / PUSHES));
    let steps = 0, maxSub = 0;
    for (let p = 1; h.queue.length; ) {
      maxSub = Math.max(maxSub, await h.step());
      steps++;
      // The next push lands mid-walk, every 7 invocations, as pushes arrive during a long index.
      if (p < PUSHES && steps % 7 === 0) (h.setTip(extend(N / PUSHES)), p++);
      expect(steps).toBeLessThan(10_000);
    }
    const total = g.size;
    expect(await h.indexed()).toBe(total);
    expect((await h.walk()).indexedTip).toBe(hex(N - 1));
    // Each engine call walks at most a page; the whole run walks each commit about once (each
    // walk's last page may re-read up to a page of indexed commits).
    expect(Math.max(...h.calls)).toBeLessThanOrEqual(LOG_PAGE);
    const walked = h.calls.reduce((a, b) => a + b, 0);
    expect(walked).toBeLessThan(total + (PUSHES + 1) * LOG_PAGE);
    expect(h.calls.length).toBeLessThan(total / LOG_PAGE + 3 * PUSHES);
    // Repo state + walk state + LOG_PAGES × (engine log + insert) + re-enqueue.
    expect(maxSub).toBeLessThanOrEqual(3 + 2 * LOG_PAGES);
    console.log(`walk: ${total} commits, ${steps} invocations, ${h.calls.length} engine pages, ${walked} walked, ≤ ${maxSub} subrequests each`);
  });

  it("a push walks only its new commits", async () => {
    const { g, extend } = history();
    const h = harness("walk-incr", g);
    h.setTip(extend(3000));
    while (h.queue.length) await h.step();
    h.calls.length = 0;
    h.setTip(extend(10));
    while (h.queue.length) await h.step();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toBeLessThanOrEqual(LOG_PAGE);
    expect(await h.indexed()).toBe(g.size);
  });

  it("a force push walks the new tip down to what's indexed; commits that left the branch stay", async () => {
    const { g, extend } = history();
    const h = harness("walk-force", g);
    const old = extend(2000);
    h.setTip(old);
    while (h.queue.length) await h.step();
    // Rewrite: 700 new commits on top of commit 1500 (the old tip's last 500 leave the branch).
    const forced = extend(700, hex(1500), "f");
    h.setTip(forced);
    while (h.queue.length) await h.step();
    expect((await h.walk()).indexedTip).toBe(forced);
    expect(await h.indexed()).toBe(g.size);
    expect(await h.has(old)).toBe(true);
  });

  it("two consumers on one walk: the duplicate step is refused and the walk completes", async () => {
    const { g, extend } = history();
    const h = harness("walk-race", g);
    h.setTip(extend(5000));
    h.queue.push("walk-race");
    while (h.queue.length) await Promise.all([h.step(), h.queue.length ? h.step() : null]);
    expect(await h.indexed()).toBe(g.size);
    expect((await h.walk()).walkTip).toBeNull();
  });

  it("an index the earlier walker stalled (top of history only, marked done) is reset and fully walked", async () => {
    const { g, extend } = history();
    const h = harness("walk-legacy", g);
    const tip = extend(12_000);
    // What the old walker left at 421k of 1M: the newest commits indexed, indexed_tip = tip, no v.
    h.setTip(tip);
    while (h.queue.length) await h.step();
    await h.raw("DELETE FROM commits WHERE repo = ? AND committer_date < ?", "walk-legacy", 6000 * 10 * 1000);
    await h.raw("UPDATE commit_walk SET v = NULL WHERE repo = ?", "walk-legacy");
    expect(await h.indexed()).toBeLessThan(g.size);
    h.calls.length = 0;
    h.setTip(tip);
    let maxSub = 0;
    while (h.queue.length) maxSub = Math.max(maxSub, await h.step());
    expect(await h.indexed()).toBe(g.size);
    expect((await h.walk()).indexedTip).toBe(tip);
    expect(maxSub).toBeLessThanOrEqual(3 + 2 * LOG_PAGES);
  });
});

