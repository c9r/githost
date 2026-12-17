import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reads, Refused, type Writer } from "../src/d1.ts";
import {
  FORGET_PAGE,
  PUSHED_AT_STEP_MS,
  REACH_RESEND_MS,
  forgetFacts,
  indexFacts,
  setReach,
  type RepoFacts,
} from "../src/facts.ts";
import { FACTS_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "facts");

function fresh(): { d1: SqliteD1; w: Writer } {
  const d1 = new SqliteD1();
  d1.migrate(MIGRATIONS);
  return { d1, w: { reads: reads(d1), expected: FACTS_MIGRATIONS.length } };
}

const base: RepoFacts = {
  id: 10,
  tenant: 2,
  owner: "Octo",
  name: "Cat",
  createdAt: 100,
  stateV: 1,
  visSeq: 1,
  public: true,
  description: "one",
  defaultBranch: "main",
};

interface Fact {
  name: string;
  full_name: string;
  description: string | null;
  public: number;
  state_v: number;
  vis_seq: number;
  pushed_at: number | null;
}

function fact(d1: SqliteD1, id = 10): Fact | undefined {
  const [r] = d1.db
    .prepare(
      "SELECT name, full_name, description, public, state_v, vis_seq, pushed_at FROM repo_facts WHERE id = ?",
    )
    .all(id);
  if (r === undefined) return undefined;
  return {
    name: String(r.name),
    full_name: String(r.full_name),
    description: r.description === null ? null : String(r.description),
    public: Number(r.public),
    state_v: Number(r.state_v),
    vis_seq: Number(r.vis_seq),
    pushed_at: r.pushed_at === null ? null : Number(r.pushed_at),
  };
}

const search = (d1: SqliteD1, q: string): number[] =>
  d1.db
    .prepare(
      "SELECT f.id FROM repos_fts JOIN repo_facts f ON f.id = repos_fts.rowid " +
        "WHERE repos_fts MATCH ? AND f.public = 1",
    )
    .all(q)
    .map((r) => Number(r.id));

void describe("the facts' writes", () => {
  void it("indexes a public repository and leaves a private one out", async () => {
    const { d1, w } = fresh();
    await indexFacts(w, [
      base,
      { ...base, id: 11, name: "Dog", public: false },
    ]);
    assert.deepEqual(fact(d1), {
      name: "Cat",
      full_name: "Octo/Cat",
      description: "one",
      public: 1,
      state_v: 1,
      vis_seq: 1,
      pushed_at: null,
    });
    assert.equal(fact(d1, 11), undefined);
    assert.deepEqual(search(d1, "one"), [10]);
  });

  void it("keeps the newest facts: an older state_v doesn't overwrite", async () => {
    const { d1, w } = fresh();
    await indexFacts(w, [{ ...base, stateV: 3, description: "three" }]);
    await indexFacts(w, [{ ...base, stateV: 2, description: "two" }]);
    assert.equal(fact(d1)?.description, "three");
    await indexFacts(w, [
      { ...base, stateV: 5, description: "five" },
      { ...base, stateV: 4, description: "four" },
    ]);
    assert.equal(fact(d1)?.description, "five", "the newest of one call");
    assert.deepEqual(search(d1, "five"), [10]);
    assert.deepEqual(search(d1, "three"), []);
  });

  void it("privatizes and publicizes by vis_seq, a late one changing nothing", async () => {
    const { d1, w } = fresh();
    await indexFacts(w, [{ ...base, pushedAt: 500 }]);
    await indexFacts(w, [{ ...base, visSeq: 2, public: false }]);
    assert.deepEqual(fact(d1), {
      name: "Cat",
      full_name: "Octo/Cat",
      description: null,
      public: 0,
      state_v: 1,
      vis_seq: 2,
      pushed_at: null,
    });
    assert.deepEqual(search(d1, "one"), []);
    await indexFacts(w, [{ ...base, visSeq: 1, public: true }]);
    assert.equal(fact(d1)?.public, 0, "a late publicize");
    await indexFacts(w, [
      { ...base, stateV: 2, visSeq: 1, public: true, description: "hidden" },
    ]);
    assert.equal(fact(d1)?.description, null, "private facts aren't kept");
    await indexFacts(w, [
      { ...base, stateV: 2, visSeq: 3, description: "back", pushedAt: 900 },
    ]);
    assert.equal(fact(d1)?.public, 1);
    assert.equal(fact(d1)?.description, "back");
    assert.equal(fact(d1)?.pushed_at, 900);
  });

  void it("moves pushed_at forward only, by the step", async () => {
    const { d1, w } = fresh();
    await indexFacts(w, [{ ...base, pushedAt: 1000 }]);
    await indexFacts(w, [{ ...base, pushedAt: 1000 + PUSHED_AT_STEP_MS - 1 }]);
    assert.equal(fact(d1)?.pushed_at, 1000);
    await indexFacts(w, [{ ...base, pushedAt: 1000 + PUSHED_AT_STEP_MS }]);
    assert.equal(fact(d1)?.pushed_at, 1000 + PUSHED_AT_STEP_MS);
    await indexFacts(w, [{ ...base, pushedAt: 10 }]);
    assert.equal(fact(d1)?.pushed_at, 1000 + PUSHED_AT_STEP_MS);
  });

  void it("forgets a tenant's own rows only, and refuses more than a page", async () => {
    const { d1, w } = fresh();
    await indexFacts(w, [base, { ...base, id: 11, tenant: 3 }]);
    assert.equal(await forgetFacts(w, 2, [10, 11]), 1);
    assert.equal(await forgetFacts(w, 2, [10, 11]), 0);
    assert.equal(fact(d1, 11)?.public, 1);
    await assert.rejects(
      forgetFacts(
        w,
        2,
        Array.from({ length: FORGET_PAGE + 1 }, (_, i) => i),
      ),
      RangeError,
    );
  });

  void it("sets reach when it changes, or as a day's refresh", async () => {
    const { d1, w } = fresh();
    assert.equal(await setReach(w, 2, [{ id: 5, repos: 3 }], 1000), 1);
    assert.equal(
      await setReach(w, 2, [{ id: 5, repos: 3 }], 2000),
      0,
      "unchanged",
    );
    assert.equal(await setReach(w, 2, [{ id: 5, repos: 4 }], 500), 0, "older");
    assert.equal(await setReach(w, 2, [{ id: 5, repos: 4 }], 3000), 1);
    assert.equal(
      await setReach(w, 2, [{ id: 5, repos: 4 }], 3000 + REACH_RESEND_MS),
      1,
    );
    const rows = d1.db
      .prepare("SELECT id, tenant, repos, at FROM account_reach")
      .all();
    assert.deepEqual(
      rows.map((r) => [r.id, r.tenant, r.repos, r.at]),
      [[5, 2, 4, 3000 + REACH_RESEND_MS]],
    );
  });

  void it("refuses to write while the store is behind the code's migrations", async () => {
    const { d1 } = fresh();
    await assert.rejects(
      indexFacts({ reads: reads(d1), expected: FACTS_MIGRATIONS.length + 1 }, [
        base,
      ]),
      (e) => e instanceof Refused && e.reason === "upgrading",
    );
  });
});

interface Stats {
  docs: number;
  name_tokens: number;
  description_tokens: number;
}

/** fts_stats as the triggers keep it, and as counted from the rows: they must agree. */
function stats(d1: SqliteD1): Stats {
  const [kept] = d1.db
    .prepare("SELECT docs, name_tokens, description_tokens FROM fts_stats")
    .all();
  const [counted] = d1.db
    .prepare(
      "SELECT count(*) AS docs, coalesce(sum(name_tokens), 0) AS name_tokens, " +
        "coalesce(sum(description_tokens), 0) AS description_tokens FROM repo_facts WHERE public = 1",
    )
    .all();
  const read = (r: Record<string, unknown> | undefined): Stats => ({
    docs: Number(r?.["docs"]),
    name_tokens: Number(r?.["name_tokens"]),
    description_tokens: Number(r?.["description_tokens"]),
  });
  assert.deepEqual(read(kept), read(counted), "fts_stats agrees with the rows");
  d1.db
    .prepare("INSERT INTO repos_fts (repos_fts) VALUES ('integrity-check')")
    .run();
  return read(kept);
}

const docFrequency = (d1: SqliteD1, term: string): number => {
  const [r] = d1.db
    .prepare("SELECT doc FROM repos_fts_v WHERE term = ?")
    .all(term);
  return r === undefined ? 0 : Number(r["doc"]);
};

void describe("the facts' ranking statistics", () => {
  void it("counts public documents and their tokens, by the index's own tokenizer", async () => {
    const { d1, w } = fresh();
    await indexFacts(w, [
      { ...base, name: "Hello-World_2", description: "Crème brûlée café" },
      { ...base, id: 11, name: "Dog", public: false, description: "secret" },
      { ...base, id: 12, name: "cafe", description: undefined },
    ]);
    assert.deepEqual(stats(d1), {
      docs: 2,
      name_tokens: 4,
      description_tokens: 3,
    });
    assert.equal(docFrequency(d1, "cafe"), 2, "café folds to cafe");
    assert.equal(
      docFrequency(d1, "secret"),
      0,
      "a private repository isn't indexed",
    );
  });

  void it("follows renames, descriptions, visibility and deletes", async () => {
    const { d1, w } = fresh();
    await indexFacts(w, [{ ...base, description: "one two" }]);
    assert.deepEqual(stats(d1), {
      docs: 1,
      name_tokens: 1,
      description_tokens: 2,
    });
    await indexFacts(w, [
      { ...base, stateV: 2, name: "big-cat", description: "one two three" },
    ]);
    assert.deepEqual(stats(d1), {
      docs: 1,
      name_tokens: 2,
      description_tokens: 3,
    });
    await indexFacts(w, [{ ...base, stateV: 2, visSeq: 2, public: false }]);
    assert.deepEqual(stats(d1), {
      docs: 0,
      name_tokens: 0,
      description_tokens: 0,
    });
    assert.deepEqual(search(d1, "big"), []);
    assert.equal(
      docFrequency(d1, "big"),
      0,
      "a privatized name leaves the index",
    );
    await indexFacts(w, [
      { ...base, stateV: 3, visSeq: 3, name: "big-cat", description: "back" },
    ]);
    assert.deepEqual(stats(d1), {
      docs: 1,
      name_tokens: 2,
      description_tokens: 1,
    });
    assert.deepEqual(search(d1, "back"), [10]);
    await forgetFacts(w, base.tenant, [10]);
    assert.deepEqual(stats(d1), {
      docs: 0,
      name_tokens: 0,
      description_tokens: 0,
    });
  });
});

void describe("migration 0002 on a store with rows", () => {
  void it("indexes only the public ones and counts their tokens from the index", () => {
    const d1 = new SqliteD1();
    d1.db.exec(readFileSync(join(MIGRATIONS, "0001-facts.sql"), "utf8"));
    d1.db.exec(
      "INSERT INTO repo_facts (id, tenant, owner_lc, name, full_name, description, created_at, public) VALUES " +
        "(10, 2, 'o', 'Hello-World', 'o/Hello-World', 'Crème brûlée café', 0, 1), " +
        "(11, 2, 'o', 'secret', 'o/secret', NULL, 0, 0), " +
        "(12, 2, 'o', 'cafe', 'o/cafe', NULL, 0, 1)",
    );
    d1.db.exec(readFileSync(join(MIGRATIONS, "0002-ranking.sql"), "utf8"));
    assert.deepEqual(stats(d1), {
      docs: 2,
      name_tokens: 3,
      description_tokens: 3,
    });
    assert.equal(docFrequency(d1, "cafe"), 2);
    assert.equal(docFrequency(d1, "secret"), 0);
  });
});

void describe("a public repository's entry", () => {
  const entry = {
    ownerId: 5,
    parentId: null,
    updatedAt: 70,
    lastPush: { accountId: 5, ref: "refs/heads/main" },
    refs: 2,
    openPulls: 1,
    archived: false,
  };
  const stored = (d1: SqliteD1): unknown => {
    const [r] = d1.db
      .prepare("SELECT entry FROM repo_facts WHERE id = 10")
      .all();
    return r === undefined || r["entry"] === null
      ? null
      : JSON.parse(String(r["entry"]));
  };

  void it("is kept while public, dropped when private, and filled again when public", async () => {
    const { d1, w } = fresh();
    await indexFacts(w, [{ ...base, entry }]);
    assert.deepEqual(stored(d1), entry);
    await indexFacts(w, [
      { ...base, stateV: 2, entry: { ...entry, refs: 3, archived: true } },
    ]);
    assert.deepEqual(stored(d1), { ...entry, refs: 3, archived: true });
    await indexFacts(w, [{ ...base, stateV: 3, visSeq: 3, public: false }]);
    assert.equal(stored(d1), null);
    await indexFacts(w, [{ ...base, stateV: 4, visSeq: 4, entry }]);
    assert.deepEqual(stored(d1), entry);
  });
});
