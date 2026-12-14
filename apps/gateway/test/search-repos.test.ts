// Repository search over DB_ACCOUNTS (S2, projects/platform/notebooks/search.md): the Registry's
// repo_facts (written from Repo DO state messages, by repository id, an hour's step for pushed_at),
// mirrored to D1, where repos_fts follows by triggers, even through the mirror's INSERT OR REPLACE.
import { constructed } from "./construct";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import { PUSHED_AT_STEP_MS, type StateMessage } from "../src/events/emit";
import { factChanges } from "../src/events/queue";
import { type Repo, SYSTEM } from "../src/repo";
import {
  DIRECTORY_WALK,
  reposQueries,
  SEARCH_RESULTS,
  searchRepos,
} from "../src/search/repos";
import { parseMeta, REPO_FIELDS } from "../src/search/metaquery";

const e = env;
const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const reg = () => e.REGISTRY.get(e.REGISTRY.idFromName("registry"));
const post = (path: string, body: unknown) =>
  SELF.fetch(`http://h${path}`, {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify(body),
  });
const drain = async () => {
  while (await runDurableObjectAlarm(reg()));
};
const facts = (id: number) =>
  runInDurableObject(
    reg(),
    (_i, st) =>
      st.storage.sql
        .exec("SELECT * FROM repo_facts WHERE id = ?", id)
        .toArray()[0] ?? null,
  );
const idOf = async (handle: string) =>
  (await e.accounts
    .prepare("SELECT id FROM repos WHERE handle = ?")
    .bind(handle)
    .first<{ id: number }>())!.id;
const search = (
  text: string,
  readable: string[] | "all" = "all",
  sort?: string,
) => {
  const q = parseMeta(text, REPO_FIELDS, ["name", "description"]);
  return searchRepos(e, {
    readable,
    q: { ...q, repos: undefined },
    sort,
    order: "desc",
    offset: 0,
    limit: 30,
  });
};
const ftsCount = async () =>
  (await e.accounts.prepare("SELECT count(*) AS n FROM repos_fts").first<{
    n: number;
  }>())!.n;

describe("repository search (S2)", () => {
  it("only public repositories have facts: by visibility event seq; facts apply by v, pushed_at by the hour, unknown ids not at all", async () => {
    for (const n of ["srs-a", "srs-b"])
      expect(
        (await post("/acceptance/repos", { name: n, writers: [], readers: [] }))
          .status,
      ).toBe(201);
    const a = await idOf("srs-a");
    const b = await idOf("srs-b");
    const row = (id: number) =>
      e.accounts
        .prepare("SELECT name, description FROM repo_facts WHERE id = ?")
        .bind(id)
        .first();
    // Created private (the acceptance interface's): no facts in the directory; its tenant has them.
    expect(await row(a)).toBeNull();
    // Turned public: a row at once, filled by the next state message. A late, older event never undoes a newer one.
    await reg().indexFacts(
      [],
      [
        { id: a, seq: 3, public: true },
        { id: b, seq: 3, public: true },
      ],
    );
    expect(await row(a)).toEqual({ name: "srs-a", description: null });
    await reg().indexFacts([], [{ id: a, seq: 2, public: false }]);
    expect(await row(a)).toEqual({ name: "srs-a", description: null });
    await reg().indexFacts([], [{ id: a, seq: 4, public: false }]);
    expect(await row(a)).toBeNull();
    await reg().indexFacts([], [{ id: a, seq: 5, public: true }]);
    // A tenant's backfill forgets private repositories' facts, never one a newer event made public.
    expect((await reg().forgetFacts([a])).value).toBe(0);
    const t = 1_800_000_000_000;
    await reg().indexFacts([
      {
        id: a,
        v: 5,
        description: "A parser for maps",
        default_branch: "main",
        pushed_at: t,
      },
    ]);
    // Older v: the description stays; a push less than an hour on: pushed_at stays.
    await reg().indexFacts([
      {
        id: a,
        v: 4,
        description: "stale",
        default_branch: "old",
        pushed_at: t + PUSHED_AT_STEP_MS - 1,
      },
    ]);
    expect(await facts(a)).toMatchObject({
      description: "A parser for maps",
      default_branch: "main",
      pushed_at: t,
      state_v: 5,
    });
    await reg().indexFacts([
      {
        id: a,
        v: 6,
        description: "A parser for atlases",
        default_branch: "main",
        pushed_at: t + PUSHED_AT_STEP_MS,
      },
    ]);
    expect(await facts(a)).toMatchObject({
      description: "A parser for atlases",
      pushed_at: t + PUSHED_AT_STEP_MS,
      state_v: 6,
    });
    // A deleted repository's late message names an id no row has.
    await reg().indexFacts([
      {
        id: 987654,
        v: 9,
        description: "ghost",
        default_branch: "main",
        pushed_at: t,
      },
    ]);
    expect(await facts(987654)).toBeNull();
    await drain();
    expect(
      await e.accounts
        .prepare(
          "SELECT description, default_branch, pushed_at FROM repo_facts WHERE id = ?",
        )
        .bind(a)
        .first(),
    ).toEqual({
      description: "A parser for atlases",
      default_branch: "main",
      pushed_at: t + PUSHED_AT_STEP_MS,
    });
  });

  it("repos_fts follows D1 through the mirror's upserts and deletes: one row per repository, integrity intact", async () => {
    const before = await ftsCount();
    expect((await search("atlases")).rows.map((r) => r.repo)).toEqual([
      "srs-a",
    ]);
    expect((await search("maps")).total).toBe(0); // the old description's words are gone
    expect((await search("srs in:name", ["srs-a", "srs-b"])).total).toBe(2);
    expect(
      (await search("srs in:name", ["srs-b"])).rows.map((r) => r.repo),
    ).toEqual(["srs-b"]); // readable only
    expect((await search("atlases in:name")).total).toBe(0);
    expect(
      (await search("srs pushed:>2020-01-01")).rows.map((r) => r.repo),
    ).toEqual(["srs-a"]);
    // The mirror upserts the same row again (INSERT OR REPLACE): the index doesn't grow.
    await reg().remirror();
    await drain();
    expect(await ftsCount()).toBe(before);
    await e.accounts
      .prepare("INSERT INTO repos_fts (repos_fts) VALUES ('integrity-check')")
      .run();
    // The Registry's part of deleting a repository (acceptance repositories can't be deleted by API).
    await reg().deleteRepo("acceptance/srs-b");
    await drain();
    expect(await ftsCount()).toBe(before - 1);
    expect((await search("srs in:name")).rows.map((r) => r.repo)).toEqual([
      "srs-a",
    ]);
  });

  it("over the whole directory, counts at most SEARCH_RESULTS and walks at most DIRECTORY_WALK, saying when either left something out", async () => {
    await reg().accountsForWrite(["acceptance"]);
    const n = DIRECTORY_WALK + 100;
    const base = 9_000_000;
    // n public repositories straight into the mirror (the triggers fill repo_recency): pushed in
    // id order, so the newest DIRECTORY_WALK by recency are the last ones, and the oldest 100
    // (pushed before 2001) lie past the walk.
    const seq = (sel: string) =>
      `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${n}) ${sel}`;
    await e.accounts.batch([
      e.accounts.prepare(
        seq(
          `INSERT INTO repos (id, full_name_lc, owner, name, handle, created_at) SELECT ${base} + i, 'capdir/r' || i, 'capdir', 'r' || i, 'capdir/r' || i, 0 FROM c`,
        ),
      ),
      e.accounts.prepare(
        seq(
          `INSERT INTO repo_facts (id, name, description, pushed_at) SELECT ${base} + i, 'r' || i, 'capdir walk', CASE WHEN i <= 100 THEN 946684800000 - 1000 + i ELSE 4000000000000 + i END FROM c`,
        ),
      ),
    ]);
    try {
      // Everything, by recency: the first SEARCH_RESULTS are exact; the total is capped and says so.
      const all = await search("user:capdir");
      expect(all.total).toBe(SEARCH_RESULTS);
      expect(all.incomplete).toBe(true);
      const recent = await search("");
      expect(recent.rows[0]?.id).toBe(base + n);
      expect(recent.incomplete).toBe(true);
      // Only the oldest 100 match, past the walk: none found, and the answer says the walk stopped.
      const old = await search("pushed:<2001-01-01");
      expect(old.rows.filter((r) => r.owner === "capdir")).toEqual([]);
      expect(old.incomplete).toBe(true);
    } finally {
      await e.accounts.batch([
        e.accounts
          .prepare("DELETE FROM repo_facts WHERE id > ? AND id <= ?")
          .bind(base, base + n),
        e.accounts
          .prepare("DELETE FROM repos WHERE id > ? AND id <= ?")
          .bind(base, base + n),
      ]);
    }
    expect(
      (
        await e.accounts
          .prepare("SELECT count(*) AS n FROM repo_recency WHERE id > ?")
          .bind(base)
          .first<{ n: number }>()
      )?.n,
    ).toBe(0);
  }, 60_000);

  it("asks one batch, sorted and paged in SQL", () => {
    const q = parseMeta("atlas user:Ann created:>2020-01-01", REPO_FIELDS, [
      "name",
      "description",
    ]);
    const [count, page] = reposQueries({
      readable: ["a"],
      q,
      sort: "updated",
      order: "asc",
      offset: 30,
      limit: 30,
    });
    expect(count.sql).toMatch(/repos_fts MATCH \?/);
    expect(page.sql).toMatch(
      /ORDER BY coalesce\(f\.pushed_at, r\.created_at\) ASC, f\.id LIMIT \? OFFSET \?/,
    );
    expect(page.params.slice(-2)).toEqual([30, 30]);
  });

  it("sorts by an unknown sort, even one every object has, as by none", () => {
    const q = parseMeta("atlas", REPO_FIELDS, ["name", "description"]);
    for (const sort of ["constructor", "toString", "nope"]) {
      const [, page] = reposQueries({
        readable: "all",
        q,
        sort,
        order: "desc",
        offset: 0,
        limit: 30,
      });
      expect(page.sql).toMatch(/ORDER BY x\.rank ASC, f\.id LIMIT/);
    }
  });

  it("a Repo DO's state message carries the facts only when they change, or pushed_at moves an hour", async () => {
    await runInDurableObject(
      await constructed(repoStub(e, "acceptance/srs-gate")),
      async (r: Repo) => {
        const st = () => r["indexState"]();
        let s = st();
        expect(s.registry).toMatchObject({ description: null });
        s.clear([]);
        expect(st().registry).toBeUndefined(); // sent: nothing new
        await r.editRepo({ description: "Maps of everything" }, SYSTEM);
        s = st();
        expect(s.registry).toMatchObject({ description: "Maps of everything" });
        expect(st().registry).toMatchObject({
          description: "Maps of everything",
        }); // not cleared until sent
        s.clear([]);
        expect(st().registry).toBeUndefined();
      },
    );
  });

  it("the index consumer folds a batch's state messages to the newest v per repository", () => {
    const m = (
      id: number | undefined,
      v: number,
      d: string | null,
      registry = true,
    ): StateMessage => ({
      type: "githost.state",
      id: `${id ?? "none"}:${v}`,
      repo: { id, full_name: `o/r${id ?? "none"}`, visibility: "private" },
      v,
      summary: null,
      reviews: [],
      ...(registry
        ? {
            registry: {
              description: d,
              default_branch: "main",
              pushed_at: null,
            },
          }
        : {}),
    });
    expect(
      factChanges([
        m(1, 2, "new"),
        m(1, 1, "old"),
        m(2, 1, null, false),
        m(undefined, 1, "no id"),
      ]),
    ).toEqual([
      {
        id: 1,
        v: 2,
        description: "new",
        default_branch: "main",
        pushed_at: null,
      },
    ]);
  });
});
