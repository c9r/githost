// Ranking across fact stores: the root's scores against FTS5's own bm25() over one store holding
// everything, with one store and with two whose local statistics disagree.
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reads } from "../src/d1.ts";
import { type Writer } from "../src/write.ts";
import { indexFacts, type RepoFacts } from "../src/facts.ts";
import {
  COUNT_CAP,
  combine,
  leafSearch,
  rank,
  type RankAnswer,
  type RankQuery,
} from "../src/rank.ts";
import { FACTS_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "facts");

function store(): { d1: SqliteD1; w: Writer } {
  const d1 = new SqliteD1();
  d1.migrate(MIGRATIONS);
  return { d1, w: { reads: reads(d1), expected: FACTS_MIGRATIONS.length } };
}

const repo = (
  id: number,
  name: string,
  description?: string,
  more: Partial<RepoFacts> = {},
): RepoFacts => ({
  id,
  tenant: 1,
  owner: "octo",
  name,
  createdAt: 1,
  stateV: 1,
  visSeq: 1,
  public: true,
  description,
  ...more,
});

// A corpus where "cat" is common in one part and rare in the other, so the two parts' IDFs differ.
const PART_A = [
  repo(1, "cat", "a cat"),
  repo(2, "cat-tools", "tools for every cat and cat owner"),
  repo(3, "catalog", "a cat catalog"),
  repo(4, "dog", "not a cat at all"),
  repo(5, "cats-and-dogs", "cat dog cat dog"),
  repo(6, "kiosk", "cat kiosk"),
];
const PART_B = [
  repo(
    11,
    "big-cat",
    "a big long description about one cat among many words here",
  ),
  repo(12, "zoo", "animals"),
  repo(13, "farm", "cows and sheep"),
  repo(14, "garden", "plants"),
  repo(15, "house", "rooms"),
  repo(16, "street", "cars"),
  repo(17, "cat", "the cat", { owner: "other", pushedAt: 50 }),
];

const query = (q: string, more: Partial<RankQuery> = {}): RankQuery => ({
  q,
  narrow: {},
  k: 100,
  sort: "best",
  ...more,
});

async function answerOf(
  facts: readonly RepoFacts[],
  q: RankQuery,
): Promise<{ answer: RankAnswer; d1: SqliteD1 }> {
  const s = store();
  await indexFacts(s.w, facts);
  return { answer: await leafSearch(s.w.reads, q), d1: s.d1 };
}

/** FTS5's own bm25 for each match in one store, made positive, by id. */
async function ftsScores(
  facts: readonly RepoFacts[],
  q: RankQuery,
): Promise<Map<number, number>> {
  const { answer } = await answerOf(facts, q);
  return new Map(answer.candidates.map((c) => [c.id, -c.local]));
}

const close = (a: number, b: number): boolean =>
  Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

void describe("ranking across fact stores", () => {
  for (const narrow of [
    {},
    { in: "name" as const },
    { in: "description" as const },
  ])
    void it(
      "scores as FTS5 does over one store, " + JSON.stringify(narrow),
      async () => {
        const q = query("cat", { narrow });
        const all = [...PART_A, ...PART_B];
        const { answer } = await answerOf(all, q);
        const want = await ftsScores(all, q);
        const got = rank(q, answer, 0, 100);
        assert.equal(got.length, want.size);
        assert.ok(want.size > 0);
        for (const r of got) {
          const w = want.get(r.id);
          assert.ok(
            w !== undefined && close(r.score, w),
            String(r.id) + ": " + String(r.score) + " vs " + String(w),
          );
        }
      },
    );

  void it("scores two stores as one index over both, where their local IDFs disagree", async () => {
    const q = query("cat");
    const a = (await answerOf(PART_A, q)).answer;
    const b = (await answerOf(PART_B, q)).answer;
    const both = combine(q, [a, b]);
    const want = await ftsScores([...PART_A, ...PART_B], q);
    const got = rank(q, both, 0, 100);
    assert.ok(want.size >= 3);
    // Each store alone would score its matches otherwise: the test bites.
    for (const part of [a, b])
      assert.ok(
        part.candidates.some((c) => !close(-c.local, want.get(c.id) ?? NaN)),
      );
    assert.deepEqual(
      got.map((r) => r.id).sort((x, y) => x - y),
      [...want.keys()].sort((x, y) => x - y),
    );
    for (const r of got) assert.ok(close(r.score, want.get(r.id) ?? NaN));
    // The order is the single index's, by score: locally the stores would rank them otherwise.
    const byScore = [...want.entries()]
      .sort(([i, x], [j, y]) => (y === x ? i - j : y - x))
      .map(([id]) => id);
    assert.deepEqual(
      got.map((r) => r.id),
      byScore,
    );
  });

  void it("puts the exact name first, from either store", async () => {
    const q = query("cat");
    const a = (await answerOf(PART_A, q)).answer;
    const b = (await answerOf(PART_B, q)).answer;
    const got = rank(q, combine(q, [a, b]), 0, 3).map((r) => r.id);
    assert.deepEqual(
      got.slice(0, 2).sort((x, y) => x - y),
      [1, 17],
    );
  });

  void it("narrows by owner and push time, and sorts by the newest push", async () => {
    const owned = query("cat", { narrow: { owner: "OTHER" } });
    assert.deepEqual(
      rank(owned, (await answerOf(PART_B, owned)).answer, 0, 10).map(
        (r) => r.id,
      ),
      [17],
    );
    const pushed = query("cat", { narrow: { pushed: { min: 10, max: null } } });
    assert.deepEqual(
      rank(pushed, (await answerOf(PART_B, pushed)).answer, 0, 10).map(
        (r) => r.id,
      ),
      [17],
    );
    const updated = query("cat", { sort: "updated" });
    const got = rank(updated, (await answerOf(PART_B, updated)).answer, 0, 10);
    assert.deepEqual(
      got.map((r) => r.id),
      [17, 11],
    );
  });

  void it("never returns a private repository, nor counts it", async () => {
    const q = query("secret");
    const { answer } = await answerOf(
      [
        repo(1, "secret", "secret", { public: false }),
        repo(2, "open", "not secret"),
      ],
      q,
    );
    assert.deepEqual(
      answer.candidates.map((c) => c.id),
      [2],
    );
    assert.equal(answer.stats.docs, 1);
    assert.deepEqual(answer.stats.df, [["secret", 1]]);
  });

  void it("pages, takes a repository in two stores once, and caps the count", async () => {
    const q = query("cat", { k: 2 });
    const a = (await answerOf(PART_A, q)).answer;
    assert.equal(a.candidates.length, 2);
    assert.equal(a.count, 6);
    const twice = combine(q, [a, a]);
    assert.equal(twice.candidates.length, 2);
    assert.equal(
      combine(q, [
        { ...a, count: 900 },
        { ...a, count: 900 },
      ]).count,
      COUNT_CAP,
    );
    assert.ok(
      combine(q, [
        { ...a, count: 900 },
        { ...a, count: 900 },
      ]).incomplete,
    );
    assert.deepEqual(rank(q, a, 1, 5).length, 1);
  });

  void it("answers no terms with nothing, and refuses too many", async () => {
    assert.equal(
      (await answerOf(PART_A, query("  ...  "))).answer.candidates.length,
      0,
    );
    await assert.rejects(
      answerOf(
        PART_A,
        query(Array.from({ length: 17 }, (_, i) => "w" + String(i)).join(" ")),
      ),
      RangeError,
    );
  });
});

void describe("a tree node's cut", () => {
  // In COMMON every document holds "cat", so its local IDF is floored and its local scores are all
  // near zero; in RARE one long document does, so its local score is large. Globally the short
  // COMMON documents score higher.
  const COMMON = Array.from({ length: 10 }, (_, i) =>
    repo(100 + i, "cat-" + String(i), "cat"),
  );
  const RARE = [
    repo(
      200,
      "zoo",
      "a long description of many animals of which one is a cat among birds fish dogs horses",
    ),
    ...Array.from({ length: 20 }, (_, i) =>
      repo(300 + i, "other-" + String(i), "nothing here"),
    ),
  ];

  void it("orders by the summed statistics before it cuts, not by each store's own", async () => {
    const q = query("cat", { k: 1 });
    const common = (await answerOf(COMMON, q)).answer;
    const rare = (await answerOf(RARE, q)).answer;
    const want = await ftsScores([...COMMON, ...RARE], query("cat"));
    const best = [...want.entries()].sort(([i, x], [j, y]) =>
      y === x ? i - j : y - x,
    )[0]?.[0];
    assert.ok(
      best !== undefined && best < 200,
      "a COMMON document is best globally",
    );
    assert.deepEqual(
      combine(q, [rare, common]).candidates.map((c) => c.id),
      [best],
    );
  });

  void it("keeps an exact name through the leaf's cut and the node's", async () => {
    const q = query("cat", { k: 1 });
    const exact = repo(
      400,
      "cat",
      "an exact name with a very long description that dilutes every term in it a great deal",
    );
    const leaf = (await answerOf([...COMMON, exact], q)).answer;
    assert.deepEqual(
      leaf.candidates.map((c) => c.id),
      [400],
    );
    const rare = (await answerOf(RARE, q)).answer;
    assert.deepEqual(
      combine(q, [rare, leaf]).candidates.map((c) => c.id),
      [400],
    );
  });

  void it("says a walk stopped short only past its bound", async () => {
    const q = query("cat");
    const { answer } = await answerOf(COMMON, q);
    assert.equal(answer.incomplete, false);
  });
});
