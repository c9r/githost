// The search commit walk (#102, src/search/consumer.ts walkCommits, Repo.addCommitPage): a walk
// resumes from its frontier, so each queue invocation walks at most LOG_PAGES pages whatever the
// history's depth, its subrequests stay fixed, and indexing N commits walks ~N commits in total
// (the walk before it restarted at the tip and paged with `after=`, O(N²): 421k of 1M at the
// scale line's depth shape). A synthetic engine stands in for `log` over a generated history
// with merges and counts what each call walks; the Repo DO holding the walk is the real one.
import { constructed } from "./construct";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { LOG_PAGE, LOG_PAGES, walkCommits } from "../src/search/consumer";
import type { EngineCommit } from "../src/search/meta";
import type { SearchEnv } from "../src/search/seam";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import { envWith } from "./env-with";

/**
 * The walk's scale: Vite's `import.meta.env.VITE_WALK_N` when set (vitest passes VITE_ variables
 * through), else 100,000. Read through Reflect rather than typing `import.meta.env` globally, since
 * vite/client's types aren't a dependency here.
 */
function walkScale(): number {
  const meta: unknown = Reflect.get(import.meta, "env");
  const n: unknown =
    typeof meta === "object" && meta !== null
      ? Reflect.get(meta, "VITE_WALK_N")
      : undefined;
  return typeof n === "string" ? Number(n) : 100_000;
}

interface Node {
  parents: string[];
  t: number;
}
const hex = (n: number, p = "") =>
  p + n.toString(16).padStart(40 - p.length, "0");

/**
 * A history of `n` main-line commits; every 97th (after the first 100) merges a 3-commit side
 * branch forked 20 commits back. `extend` grows it, so a push can be appended.
 */
function history() {
  const g = new Map<string, Node>();
  let n = 0;
  const extend = (
    k: number,
    base: string | null = n > 0 ? hex(n - 1) : null,
    prefix = "",
  ) => {
    let prev = base;
    let last = "";
    for (let j = 0; j < k; j++, n++) {
      const id = hex(n, prefix);
      const parents = prev !== null ? [prev] : [];
      if (prefix === "" && n > 100 && n % 97 === 0) {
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
    const { start, limit } = await req.json<{
      start: string[];
      limit: number;
    }>();
    const heap = [...new Set(start)];
    const seen = new Set(heap);
    const out: EngineCommit[] = [];
    const node = (id: string) => {
      const c = g.get(id);
      if (c === undefined) throw new Error(`no commit ${id} in the history`);
      return c;
    };
    while (heap.length > 0 && out.length < limit) {
      let bi = 0;
      let bt = -Infinity;
      for (const [i, h] of heap.entries()) {
        const t = node(h).t;
        if (t > bt) {
          bt = t;
          bi = i;
        }
      }
      const [id] = heap.splice(bi, 1);
      if (id === undefined) throw new Error("empty heap");
      const c = node(id);
      const sig = { name: "a", email: "a@x.invalid", at: c.t * 1000 };
      out.push({
        oid: id,
        parents: c.parents,
        author: sig,
        committer: sig,
        message: `commit ${id.slice(-6)}`,
      });
      for (const p of c.parents)
        if (!seen.has(p)) {
          seen.add(p);
          heap.push(p);
        }
    }
    calls.push(out.length);
    return Response.json(out);
  };
}

/** A queue-driven run of the walk: the real Repo DO with a fake tip, counting engine, queue and Repo DO calls. */
// What walkCommits calls of its bindings (method syntax, so the real bindings satisfy the types).
type RepoFake = {
  [K in "stateFor" | "commitWalk" | "addCommitPage"]: (
    ...args: Parameters<Repo[K]>
  ) => Promise<Awaited<ReturnType<Repo[K]>>>;
};
type EngineFake = { fetch(req: Request): Promise<Response> };
type Namespace<S> = { idFromName(name: string): unknown; get(id: unknown): S };

function harness(repo: string, g: Map<string, Node>) {
  const calls: number[] = [];
  const queue: string[] = [];
  let tip = "";
  let used = 0;
  const count = <T extends object>(o: T): T =>
    new Proxy(o, {
      get: (t, k) => {
        const v: unknown = Reflect.get(t, k);
        return typeof v === "function" && k !== "then"
          ? (...a: unknown[]): unknown => {
              used++;
              return Reflect.apply(v, t, a);
            }
          : v;
      },
    });
  const real: SearchEnv = env;
  const stub = repoStub(real, `acceptance/${repo}`);
  const built = constructed(stub);
  const fake: RepoFake = {
    stateFor: async () => ({
      head: "refs/heads/main",
      refs: [{ name: "refs/heads/main", oid: tip, peeled: null }],
      packs: [],
      key: repo,
    }),
    commitWalk: async () => (await built).commitWalk(),
    addCommitPage: (t, f, c) => stub.addCommitPage(t, f, c),
  };
  const repos: Namespace<RepoFake> = {
    idFromName: () => ({}),
    get: () => count(fake),
  };
  const engines: Namespace<EngineFake> = {
    idFromName: () => ({}),
    get: () => count({ fetch: engine(g, calls) }),
  };
  const searchIndex: { send(body: unknown): Promise<unknown> } = count({
    send: async () => void queue.push(repo),
  });
  const e = envWith({
    ENGINE_URL: "http://engine",
    INTERNAL_SECRET: "s",
    REPO: repos,
    EngineDomain: engines,
    SEARCH_INDEX: searchIndex,
  });
  return {
    calls,
    queue,
    setTip: (t: string) => ((tip = t), queue.push(repo)),
    /** One invocation; returns its subrequests. */
    step: async () => {
      used = 0;
      queue.shift();
      await walkCommits(e, repo);
      return used;
    },
    walk: () => stub.commitWalk(),
    indexed: () =>
      runInDurableObject(
        stub,
        (_i, st) =>
          st.storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM commit_index")
            .one().n,
      ),
    has: (oid: string) =>
      runInDurableObject(
        stub,
        (_i, st) =>
          st.storage.sql
            .exec("SELECT 1 FROM commit_index WHERE oid = ?", oid)
            .toArray().length > 0,
      ),
  };
}

describe("search commit walk (#102)", () => {
  it(
    "indexes 100k commits with merges in linear work: one page per step, fixed subrequests, pushes mid-walk",
    { timeout: 600_000 },
    async () => {
      const N = walkScale(),
        PUSHES = 10;
      const { g, extend } = history();
      const h = harness("walk-linear", g);
      h.setTip(extend(N / PUSHES));
      let steps = 0,
        maxSub = 0;
      for (let p = 1; h.queue.length > 0;) {
        maxSub = Math.max(maxSub, await h.step());
        steps++;
        // The next push lands mid-walk, every 7 invocations, as pushes arrive during a long index.
        if (p < PUSHES && steps % 7 === 0) {
          h.setTip(extend(N / PUSHES));
          p++;
        }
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
      console.log(
        `walk: ${total} commits, ${steps} invocations, ${h.calls.length} engine pages, ${walked} walked, ≤ ${maxSub} subrequests each`,
      );
    },
  );

  it("a push walks only its new commits", async () => {
    const { g, extend } = history();
    const h = harness("walk-incr", g);
    h.setTip(extend(3000));
    while (h.queue.length > 0) await h.step();
    h.calls.length = 0;
    h.setTip(extend(10));
    while (h.queue.length > 0) await h.step();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toBeLessThanOrEqual(LOG_PAGE);
    expect(await h.indexed()).toBe(g.size);
  });

  it("a force push walks the new tip down to what's indexed; commits that left the branch stay", async () => {
    const { g, extend } = history();
    const h = harness("walk-force", g);
    const old = extend(2000);
    h.setTip(old);
    while (h.queue.length > 0) await h.step();
    // Rewrite: 700 new commits on top of commit 1500 (the old tip's last 500 leave the branch).
    const forced = extend(700, hex(1500), "f");
    h.setTip(forced);
    while (h.queue.length > 0) await h.step();
    expect((await h.walk()).indexedTip).toBe(forced);
    expect(await h.indexed()).toBe(g.size);
    expect(await h.has(old)).toBe(true);
  });

  it("two consumers on one walk: the duplicate step is refused and the walk completes", async () => {
    const { g, extend } = history();
    const h = harness("walk-race", g);
    h.setTip(extend(5000));
    h.queue.push("walk-race");
    while (h.queue.length > 0)
      await Promise.all([h.step(), h.queue.length > 0 ? h.step() : null]);
    expect(await h.indexed()).toBe(g.size);
    expect((await h.walk()).walkTip).toBeNull();
  });
});
