// A wiki's search by what its pages say (wiki/wiki-index-ops.ts), in the Workers runtime: the index
// brought up to the branch from a fake engine's files, by a search or the queue, and the words, marks
// and refusals of the search over it.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import type { CodeAction, Granted } from "@githost/engine/contract";
import { describe, expect, it } from "vitest";
import * as Acts from "../src/acts/acts.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import * as WikiIndexOps from "../src/wiki/wiki-index-ops.ts";
import type * as Wiki from "../src/wiki/wiki.ts";
import { linesOf, matchOf, showing } from "../src/wiki/wiki-query.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

let nextId = 8700;
let nextOid = 1;
const oid = (): string => (nextOid++).toString(16).padStart(40, "0");

/** A wiki whose branch the test moves, and the engine calls its index made. */
interface World {
  readonly wikiId: number;
  readonly commits: Map<string, Map<string, { oid: string; text: string }>>;
  readonly calls: string[];
  /** The action the engine fails, if any. */
  fail: CodeAction | undefined;
  visibility: "public" | "private";
  tip: string;
  /** What the wiki handed its repository, call by call. */
  readonly shared: Wiki.Shared[];
  /** Whether the repository refuses what it's handed. */
  refuseShare: boolean;
}

const domain = (w: World): DurableObjectStub<RepoDomain> =>
  env.RepoDomain.getByName(
    "r" + String(w.wikiId),
  ) as DurableObjectStub<RepoDomain>;

function answer(w: World, action: CodeAction, p: Engine.Params): unknown {
  w.calls.push(action);
  if (action === w.fail)
    return { ok: false, status: 500, message: "failed, by this test" };
  const files = w.commits.get(String(p["commit"]));
  if (files === undefined) throw new Error("no such commit");
  const size = (text: string): number => new TextEncoder().encode(text).length;
  if (action === "tree")
    return {
      ok: true,
      value: {
        entries: [...files].map(([path, f]) => ({
          name: path,
          path,
          type: "blob",
          mode: "100644",
          oid: f.oid,
          size: size(f.text),
        })),
        truncated: false,
      },
    };
  if (action !== "blobs") throw new Error("unexpected " + action);
  const paths: unknown = p["paths"];
  return {
    ok: true,
    value: {
      files: (Array.isArray(paths) ? paths : []).map((path: unknown) => {
        const f = files.get(String(path));
        return {
          path,
          oid: f?.oid ?? null,
          // As code.rs: a file past 256 KiB without its text.
          text: f === undefined || size(f.text) > 256 << 10 ? null : f.text,
        };
      }),
    },
  };
}

async function wiki(): Promise<World> {
  const w: World = {
    wikiId: nextId++,
    commits: new Map(),
    calls: [],
    fail: undefined,
    visibility: "public",
    tip: ZERO_OID,
    shared: [],
    refuseShare: false,
  };
  const parentId = w.wikiId + 100_000;
  const name = "searched" + String(w.wikiId) + ".wiki";
  await runInDurableObject(domain(w), (instance: RepoDomain) => {
    const real = instance.portsOf();
    instance.ports = {
      ...real,
      engine: {
        ...noEngine,
        code<T>(
          _granted: Granted,
          action: CodeAction,
          params: Engine.Params,
        ): Promise<Engine.Answer<T>> {
          return new Response(JSON.stringify(answer(w, action, params))).json<
            Engine.Answer<T>
          >();
        },
      },
      wikis: {
        construct: () => Promise.reject(new Error("unexpected construct")),
        sync: () => Promise.reject(new Error("unexpected sync")),
        purge: () => Promise.reject(new Error("unexpected purge")),
        share: async (to, s) => {
          if (to !== parentId)
            throw new Error("shared with another repository");
          if (w.refuseShare) throw new Error("refused, by this test");
          w.shared.push(s);
        },
        state: async () => ({
          parentId,
          version: 1,
          name,
          ownerId: 11,
          tenantId: 11,
          visibility: w.visibility,
          state: "live",
          archived: false,
          hasWiki: true,
        }),
      },
    };
  });
  const made = await domain(w).fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization:
        "Bearer " +
        (await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "construct", anonymous: true },
        })),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId: w.wikiId,
      ownerId: 11,
      tenantId: 11,
      name,
      visibility: "public",
      wikiOf: parentId,
      settings: { hasIssues: false, hasProjects: false, hasWiki: true },
    }),
  });
  expect(made.status).toBe(201);
  return w;
}

/** A commit with exactly these files; a file that says what it said keeps its blob. */
async function commit(
  w: World,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  const before = w.commits.get(w.tip);
  const to = oid();
  w.commits.set(
    to,
    new Map(
      Object.entries(files).map(([path, text]) => {
        const was = before?.get(path);
        return [path, was?.text === text ? was : { oid: oid(), text }];
      }),
    ),
  );
  await runInDurableObject(domain(w), (instance: RepoDomain) => {
    const c = instance.initContext();
    if (c === undefined) throw new Error("not constructed");
    c.storage.transactionSync(() => {
      RefsSql.apply(
        c.sql,
        [{ name: "refs/heads/main", old: w.tip, new: to }],
        { act: Acts.nobody, reason: "push", session: null },
        Date.now(),
        false,
      );
    });
  });
  w.tip = to;
}

/** A search signed out, as a front asks for one: its seal names nobody. */
const ask = async (w: World, query: string): Promise<Response> =>
  domain(w).fetch("https://repo/wiki/search?" + query, {
    headers: {
      authorization:
        "Bearer " +
        (await testSeal({
          iss: "api",
          key: TEST_KEYS.apiPrivate,
          sub: { kind: "service", purpose: "collab", anonymous: true },
        })),
    },
  });

async function search(w: World, q: string): Promise<Wiki.Found> {
  const res = await ask(w, new URLSearchParams({ q }).toString());
  expect(res.status, q).toBe(200);
  return res.json<Wiki.Found>();
}

const names = async (w: World, q: string): Promise<string[]> =>
  (await search(w, q)).pages.map((p) => p.name).toSorted();

/** One queued step (wiki/index). */
const queued = (w: World): Promise<void> =>
  runInDurableObject(domain(w), async (instance: RepoDomain) => {
    const c = instance.initContext();
    if (c === undefined) throw new Error("not constructed");
    await WikiIndexOps.receive(c);
  });

const stored = (w: World, q: string): Promise<number> =>
  runInDurableObject(
    domain(w),
    (_: RepoDomain, state) =>
      state.storage.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM wiki_pages_fts WHERE wiki_pages_fts MATCH ?",
          q,
        )
        .one().n,
  );

describe("a wiki's search", () => {
  it("finds the pages of a wiki nobody indexed, at the first search", async () => {
    const w = await wiki();
    await commit(w, {
      "Home.md": "# Home\n\nHow we deploy.\n",
      "ops/Rollback-Plan.md": "Undo a release.\n",
      "_Sidebar.md": "deploy\n",
      "notes.txt": "deploy\n",
    });
    expect(await search(w, "deploying")).toMatchObject({
      state: "current",
      total: 1,
      truncated: false,
      pages: [
        {
          name: "Home",
          path: "Home.md",
          title: "Home",
          titleRanges: [],
          lines: [
            {
              line: 3,
              text: "How we deploy.",
              ranges: [[7, 13]],
              before: false,
              after: false,
            },
          ],
        },
      ],
    });
    expect(w.calls).toEqual(["tree", "blobs"]);
    // Nothing to read again until the branch moves.
    expect(await search(w, "rollback")).toMatchObject({
      pages: [
        {
          name: "Rollback-Plan",
          title: "Rollback Plan",
          titleRanges: [[0, 8]],
          lines: [],
        },
      ],
    });
    expect(w.calls).toHaveLength(2);
  });

  it("finds a page as it is now, and no longer by words it lost, reading only what changed", async () => {
    const w = await wiki();
    await commit(w, {
      "A.md": "walrus\n",
      "B.md": "walrus\n",
      "C.md": "fox\n",
    });
    expect(await names(w, "walrus")).toEqual(["A", "B"]);
    await commit(w, { "A.md": "heron\n", "C.md": "fox\n" });
    expect(await names(w, "walrus")).toEqual([]);
    expect(await names(w, "heron")).toEqual(["A"]);
    expect(await names(w, "fox")).toEqual(["C"]);
  });

  it("answers each page with its own title and lines, after a wiki is started, replaced and edited", async () => {
    // As the seed's geo/atlas: a first page through MCP, a pushed history in its place, then one
    // page saved again.
    const w = await wiki();
    await commit(w, { "Home.md": "# atlas\n" });
    expect(await names(w, "atlas")).toEqual(["Home"]);
    const story = {
      "Home.md": "Home: from the query to the gazetteer.\n",
      "Getting-Started.md": "Getting Started: as the gazetteer spells it.\n",
      "_Sidebar.md": "- [[Home]]\n",
      "_Footer.md": "Kept by the geo team.\n",
      "design/Architecture.md": "Architecture: then the gazetteer.\n",
      "design/Data-Sources.md": "Data Sources: the old gazetteer's table.\n",
      "ops/On-Call.md": "On Call: one person.\n",
      "ops/Release-Process.md": "Release Process: a pull request.\n",
    };
    await commit(w, story);
    await queued(w);
    await commit(w, {
      ...story,
      "Getting-Started.md":
        "Getting Started: as the gazetteer spells it. A miss answers 404.\n",
    });
    const found = await search(w, "gazetteer");
    expect(found.total).toBe(4);
    expect(
      found.pages
        .map((p) => [p.path, p.title, p.lines.map((l) => l.text)] as const)
        .toSorted(([a], [b]) => a.localeCompare(b)),
    ).toEqual([
      [
        "design/Architecture.md",
        "Architecture",
        ["Architecture: then the gazetteer."],
      ],
      [
        "design/Data-Sources.md",
        "Data Sources",
        ["Data Sources: the old gazetteer's table."],
      ],
      [
        "Getting-Started.md",
        "Getting Started",
        ["Getting Started: as the gazetteer spells it. A miss answers 404."],
      ],
      ["Home.md", "Home", ["Home: from the query to the gazetteer."]],
    ]);
  });

  it("drops a page's old words even when its new ones can't be read, and says it's behind", async () => {
    const w = await wiki();
    await commit(w, { "A.md": "a secret walrus\n", "B.md": "fox\n" });
    expect(await names(w, "walrus")).toEqual(["A"]);
    await commit(w, { "A.md": "heron\n", "B.md": "fox\n" });
    w.fail = "blobs";
    expect(await search(w, "walrus OR fox")).toMatchObject({
      state: "behind",
      pages: [{ name: "B" }],
    });
    expect(await stored(w, "walrus")).toBe(0);
    w.fail = undefined;
    expect(await search(w, "heron")).toMatchObject({
      state: "current",
      pages: [{ name: "A" }],
    });
  });

  it("says a wiki's pages are being read for the first time, rather than that nothing matches", async () => {
    const w = await wiki();
    await commit(w, { "A.md": "walrus\n" });
    w.fail = "tree";
    expect(await search(w, "walrus")).toMatchObject({
      state: "new",
      total: 0,
      pages: [],
    });
  });

  it("reads 100 pages a step, and the queue goes on from there", async () => {
    const w = await wiki();
    const files = Object.fromEntries(
      Array.from({ length: 230 }, (_, i) => [
        "P" + String(i) + ".md",
        "walrus " + String(i) + "\n",
      ]),
    );
    await commit(w, files);
    expect(await search(w, "walrus")).toMatchObject({
      state: "new",
      total: 100,
    });
    await queued(w);
    await queued(w);
    expect(await search(w, "walrus")).toMatchObject({
      state: "current",
      total: 230,
    });
    const last = await ask(w, "q=walrus&page=5&per_page=50");
    expect((await last.json<Wiki.Found>()).pages).toHaveLength(30);
  });

  it("keeps a step's rows to the wiki's pages and the pages that changed, on a wiki of 400 pages", async () => {
    const w = await wiki();
    const pages = (changed: number): Record<string, string> =>
      Object.fromEntries(
        Array.from({ length: 400 }, (_, i) => [
          "Area-" + String(i % 8) + "/Page-" + String(i) + ".md",
          "# Page " +
            String(i) +
            "\n\nHow the walrus deploys, " +
            "and what it reads, ".repeat(40) +
            (i < changed ? "edited " : "") +
            String(i) +
            "\n",
        ]),
      );
    /** One step's rows, read and written, and whether it finished. */
    const measured = (): Promise<{
      read: number;
      written: number;
      changed: number;
      done: boolean;
    }> =>
      runInDurableObject(domain(w), async (instance: RepoDomain) => {
        const c = instance.initContext();
        if (c === undefined) throw new Error("not constructed");
        const cursors: { rowsRead: number; rowsWritten: number }[] = [];
        const sql = new Proxy(c.sql, {
          get(target, key) {
            if (key !== "exec") return Reflect.get(target, key) as unknown;
            return (query: string, ...bindings: unknown[]) => {
              const cursor = target.exec(query, ...bindings);
              cursors.push(cursor);
              return cursor;
            };
          },
        });
        // FTS5's own writes to its tables are in no cursor's count: total_changes() has them.
        const changes = (): number =>
          c.sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
        const before = changes();
        const done = await WikiIndexOps.step({ ...c, sql });
        return {
          read: cursors.reduce((n, k) => n + k.rowsRead, 0),
          written: cursors.reduce((n, k) => n + k.rowsWritten, 0),
          changed: changes() - before,
          done,
        };
      });
    await commit(w, pages(0));
    const first = await measured();
    const rest = [await measured(), await measured(), await measured()];
    await commit(w, pages(2));
    const two = await measured();
    const idle = await measured();
    console.log(
      "wiki index rows, 400 pages: " +
        JSON.stringify({ first, rest, two, idle }),
    );
    expect(first.done).toBe(false);
    expect(rest.map((s) => s.done)).toEqual([false, false, true]);
    // A step reads a row for each page indexed already, and writes about 5 a page it indexes (its row,
    // the index's, and its mark to hand its repository): 9 read and 500 written for the first 100 of
    // these, on GitHub's machines (300 before the marks).
    expect(first.read).toBeLessThan(100);
    expect(first.written).toBeLessThan(100 * 6);
    // Two pages changed: a row read for each page there, and only those two rewritten.
    expect(two.done).toBe(true);
    expect(two.read).toBeLessThan(400 + 200);
    expect(two.written).toBeLessThan(400);
    // Nothing moved: the tip and the index's own row, and nothing written.
    expect(idle).toEqual({ read: 3, written: 0, changed: 0, done: true });
  });

  it("writes a long page's words in few rows: 100 pages of 16 KiB in one step", async () => {
    const w = await wiki();
    await commit(
      w,
      Object.fromEntries(
        Array.from({ length: 100 }, (_, i) => [
          "Long-" + String(i) + ".md",
          Array.from(
            { length: 1_700 },
            (_, j) => "w" + String(i) + "x" + String(j),
          ).join(" ") + "\n",
        ]),
      ),
    );
    const changed = await runInDurableObject(
      domain(w),
      async (instance: RepoDomain) => {
        const c = instance.initContext();
        if (c === undefined) throw new Error("not constructed");
        const n = (): number =>
          c.sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
        const before = n();
        expect(await WikiIndexOps.step(c)).toBe(true);
        return n() - before;
      },
    );
    console.log(
      "wiki index rows, 100 pages of 16 KiB: " + JSON.stringify({ changed }),
    );
    // About 10 rows a page at FTS5's page size of 64,000 (0002-page-size.sql); about 60 at its default.
    expect(changed).toBeLessThan(100 * 20);
  });

  it("finds a page too long to index by its title", async () => {
    const w = await wiki();
    await commit(w, {
      "Long-Log.md": "walrus ".repeat(50_000),
      "Short.md": "walrus\n",
    });
    expect(await names(w, "walrus")).toEqual(["Short"]);
    expect(await names(w, "log")).toEqual(["Long-Log"]);
  });

  it("puts a page named for the words first, and a short page before a long one", async () => {
    const w = await wiki();
    await commit(w, {
      "Deploy.md": "How it goes out.\n",
      "Log.md": "deploy\n" + "and many other words besides\n".repeat(200),
      "Short.md": "We deploy on Fridays.\n",
      "Other.md": "Nothing.\n",
      "More.md": "Nothing here either.\n",
    });
    expect((await search(w, "deploy")).pages.map((p) => p.name)).toEqual([
      "Deploy",
      "Short",
      "Log",
    ]);
  });

  it("reads words with punctuation as they're written, phrases, NOT, OR, and a word's start", async () => {
    const w = await wiki();
    await commit(w, {
      "Tool.md": "Call save_wiki_page to save.\n",
      "Apart.md": "The page of the wiki you save.\n",
      "Script.md": "Run away.ts there.\n",
      "Issue.md": "See #395, on feat/395-links.\n",
      "Cafe.md": "The café's status.\n",
    });
    const finds: readonly (readonly [string, readonly string[]])[] = [
      ["save_wiki_page", ["Tool"]],
      ["away.ts", ["Script"]],
      ["#395", ["Issue"]],
      ["feat/395-links", ["Issue"]],
      ["feat/395-x", []],
      ["save wiki page", ["Apart", "Tool"]],
      ['"wiki page"', ["Tool"]],
      ["wiki NOT call", ["Apart"]],
      ["script OR cafe OR nothing", ["Cafe", "Script"]],
      ["stat*", ["Cafe"]],
      ["stat", []],
      ["cafes", ["Cafe"]],
      ['title : "x" ) ( *', []],
      ["near(call save)", []],
    ];
    for (const [q, pages] of finds) expect(await names(w, q), q).toEqual(pages);
  });

  it("refuses a search with no word to look for, and a page that isn't one", async () => {
    const w = await wiki();
    for (const q of ["q=", "", "q=%22%22", "q=NOT+fox", "q=--", "q=a&page=0"])
      expect((await ask(w, q)).status, q).toBe(422);
  });

  it("answers a wiki with no pages, and nobody who can't read it", async () => {
    const w = await wiki();
    expect(await search(w, "walrus")).toMatchObject({
      state: "current",
      total: 0,
    });
    await commit(w, { "A.md": "walrus\n" });
    expect(await names(w, "walrus")).toEqual(["A"]);
    // Signed out with no seal at all, as the web asks for a public page.
    const bare = await domain(w).fetch("https://repo/wiki/search?q=walrus");
    expect(bare.status).toBe(200);
    expect((await bare.json<Wiki.Found>()).pages).toHaveLength(1);
    w.visibility = "private";
    const res = await ask(w, "q=walrus");
    expect([401, 404]).toContain(res.status);
    expect(await res.text()).not.toContain("walrus");
  });
});

describe("a page's lines", () => {
  const O = "\u0001";
  const C = "\u0002";

  it("marks a phrase on both lines it runs over", () => {
    expect([...linesOf(`a ${O}wiki\r\npage${C} b`)]).toEqual([
      { text: "a wiki", ranges: [[2, 6]] },
      { text: "page b", ranges: [[0, 4]] },
    ]);
  });

  it("shows the lines with the most of the words, in the page's order", () => {
    const one = `${O}fox${C}\n`;
    const shown = showing(one.repeat(7) + `${O}fox${C} ${O}hen${C}\n`);
    expect(shown.map((l) => l.line)).toEqual([1, 2, 3, 4, 8]);
  });

  it("cuts a long line around its first match, never inside a character", () => {
    const [l] = showing("😀".repeat(2000) + `x${O}fox${C}` + "y".repeat(3000));
    expect(l).toMatchObject({ line: 1, before: true, after: true });
    const [a, b] = l?.ranges[0] ?? [0, 0];
    expect(l?.text.slice(a, b)).toBe("fox");
    expect(l?.text.isWellFormed()).toBe(true);
    expect(l?.text.length).toBeLessThanOrEqual(1001);
  });

  it("keeps FTS5's syntax in a word as text", () => {
    expect(matchOf('a"b OR title:c')).toEqual({
      ok: true,
      match: '(("a b")) OR (("title:c"))',
    });
  });
});

describe("pages handed to the repository for searches across wikis", () => {
  /** One wiki/share, as the queue runs it, and whether another is queued. */
  async function share(w: World): Promise<boolean> {
    return runInDurableObject(domain(w), async (instance: RepoDomain) => {
      const c = instance.initContext();
      if (c === undefined) throw new Error("not constructed");
      // As the queue runs it: the message it runs is gone first.
      c.sql.exec("DELETE FROM actor_queue WHERE type = 'wiki/share'");
      await WikiIndexOps.share(c);
      return (
        c.sql
          .exec("SELECT 1 FROM actor_queue WHERE type = 'wiki/share'")
          .toArray().length > 0
      );
    });
  }
  const sent = (w: World): string[] =>
    w.shared
      .flatMap((s) => s.pages)
      .map((p) => (p.page === null ? "-" : "+") + p.path);

  it("hands over each page that changed or went, once, and tries again after a refusal", async () => {
    const w = await wiki();
    await commit(w, { "Home.md": "# Home\nDeploying", "Old.md": "old words" });
    await search(w, "deploying");
    expect(await share(w)).toBe(false);
    expect(sent(w).sort()).toEqual(["+Home.md", "+Old.md"]);
    expect(w.shared[0]?.wikiId).toBe(w.wikiId);
    const home = w.shared[0]?.pages.find((p) => p.path === "Home.md")?.page;
    expect(home).toMatchObject({
      title: "Home",
      updatedAt: null,
      updatedBy: null,
    });
    expect(home?.text).toContain("Deploying");
    // Nothing changed: nothing to send.
    w.shared.length = 0;
    expect(await share(w)).toBe(false);
    expect(w.shared).toEqual([]);
    // One page changes and one goes; a refusal keeps both for the next try, a minute on.
    await commit(w, { "Home.md": "# Home\nReleasing" });
    await search(w, "releasing");
    w.refuseShare = true;
    expect(await share(w)).toBe(true);
    expect(w.shared).toEqual([]);
    w.refuseShare = false;
    await share(w);
    expect(sent(w).sort()).toEqual(["+Home.md", "-Old.md"]);
    expect(
      w.shared[0]?.pages.find((p) => p.path === "Home.md")?.page?.text,
    ).toContain("Releasing");
  });

  it("hands over a large wiki twenty pages a call, queuing the next", async () => {
    const w = await wiki();
    await commit(
      w,
      Object.fromEntries(
        Array.from({ length: 45 }, (_, i) => [
          "P" + String(i) + ".md",
          "page " + String(i),
        ]),
      ),
    );
    await search(w, "page");
    expect(await share(w)).toBe(true);
    expect(await share(w)).toBe(true);
    expect(await share(w)).toBe(false);
    expect(w.shared.map((s) => s.pages.length)).toEqual([20, 20, 5]);
    expect(new Set(sent(w)).size).toBe(45);
  });
});
