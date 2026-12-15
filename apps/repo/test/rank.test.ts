// The ranked search tree's node (POST /rank/search) on workerd's D1: one store today, its answer
// scored at the root as FTS5 would, and only repo's `rank` seal let in.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { reads, type D1Like } from "@githost/directory/d1";
import { indexFacts, type RepoFacts } from "@githost/directory/facts";
import { rank, type RankAnswer, type RankQuery } from "@githost/directory/rank";
import { FACTS_MIGRATIONS } from "@githost/directory/schema";
import type { FactStores } from "../src/fact-stores.ts";
import { handleRepoService } from "../src/service.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const repo = (id: number, name: string, description: string): RepoFacts => ({
  id,
  tenant: 7,
  owner: "rankers",
  name,
  createdAt: 1,
  stateV: 1,
  visSeq: 1,
  public: true,
  description,
});

const query = (q: string, more: Partial<RankQuery> = {}): RankQuery => ({
  q,
  narrow: {},
  k: 10,
  sort: "best",
  ...more,
});

async function search(token: string, body: unknown): Promise<Response> {
  return handleRepoService(
    new Request("https://repo.local/rank/search", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    env,
  );
}

const seal = (purpose: string): Promise<string> =>
  testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

describe("the ranked search tree", () => {
  it("answers for its stores, and the root ranks their candidates by global BM25", async () => {
    await indexFacts(
      { reads: reads(env.facts), expected: FACTS_MIGRATIONS.length },
      [
        repo(880001, "quokka", "a quokka"),
        repo(880002, "quokka-tools", "tools for quokka quokka keepers"),
        repo(
          880003,
          "wombat",
          "not a quokka, a wombat with a long description",
        ),
      ],
    );
    const q = query("quokka");
    const res = await search(await seal("rank"), { query: q, from: 0, to: 1 });
    expect(res.status).toBe(200);
    const answer = await res.json<RankAnswer>();
    expect(answer.count).toBe(3);
    expect(answer.incomplete).toBe(false);
    expect(answer.stats.df).toEqual([["quokka", 3]]);
    const ranked = rank(q, answer, 0, 10);
    // The exact name first; then, as FTS5's own bm25 orders them, the rest.
    expect(ranked[0]?.id).toBe(880001);
    for (const r of ranked) {
      const local = answer.candidates.find((c) => c.id === r.id)?.local;
      expect(r.score).toBeCloseTo(-(local ?? 0), 9);
    }
  });

  it("lets in only repo's rank seal, and refuses a body that isn't one", async () => {
    const body = { query: query("quokka"), from: 0, to: 1 };
    expect((await search(await seal("sources"), body)).status).toBe(403);
    const token = await seal("rank");
    expect((await search(token, { ...body, to: 2 })).status).toBe(400);
    expect(
      (await search(token, { ...body, query: { ...body.query, k: 0 } })).status,
    ).toBe(400);
    const many = Array.from({ length: 17 }, (_, i) => "w" + String(i)).join(
      " ",
    );
    expect((await search(token, { ...body, query: query(many) })).status).toBe(
      400,
    );
  });
});

describe("the tree past one node", () => {
  // Ten stand-in stores (each the one `facts`, so each holds the same rows), one of them down: the
  // root splits them among children, and the failed store leaves the answer incomplete.
  const down: D1Like = {
    withSession: () => ({
      prepare: (sql) => env.facts.withSession().prepare(sql),
      batch: async () => {
        throw new Error("store 3 is down");
      },
      getBookmark: () => null,
    }),
  };
  const stores: FactStores = {
    count: 10,
    store: (i) => (i === 3 ? down : env.facts),
  };

  it("splits among children, sums their statistics, and marks a failed store incomplete", async () => {
    await indexFacts(
      { reads: reads(env.facts), expected: FACTS_MIGRATIONS.length },
      [repo(880101, "platypus", "a platypus")],
    );
    const q = query("platypus");
    const one = await handleRepoService(
      new Request("https://repo.local/rank/search", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + (await seal("rank")),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query: q, from: 0, to: 1 }),
      }),
      env,
      { stores },
    );
    const single = await one.json<RankAnswer>();
    const res = await handleRepoService(
      new Request("https://repo.local/rank/search", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + (await seal("rank")),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query: q, from: 0, to: 10 }),
      }),
      env,
      { stores },
    );
    expect(res.status).toBe(200);
    const answer = await res.json<RankAnswer>();
    // Ten stores split among five children of two (⌈10 / 8⌉ each); nine answered, one failed.
    expect(answer.incomplete).toBe(true);
    expect(answer.stats.docs).toBe(single.stats.docs * 9);
    expect(answer.stats.df).toEqual([["platypus", 9]]);
    expect(answer.candidates.map((c) => c.id)).toEqual([880101]);
  });

  it("asks no store about a query with no terms, and refuses a body that isn't JSON", async () => {
    const none: FactStores = {
      count: 10,
      store: () => {
        throw new Error("no store should be asked");
      },
    };
    const call = async (body: string): Promise<Response> =>
      handleRepoService(
        new Request("https://repo.local/rank/search", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + (await seal("rank")),
            "Content-Type": "application/json",
          },
          body,
        }),
        env,
        { stores: none },
      );
    const empty = await call(
      JSON.stringify({ query: query("  ...  "), from: 0, to: 10 }),
    );
    expect(await empty.json<RankAnswer>()).toMatchObject({
      candidates: [],
      incomplete: false,
    });
    expect((await call("{")).status).toBe(400);
  });
});
