import assert from "node:assert/strict";
import { test } from "node:test";
import {
  pagesFound,
  pagesQuery,
  passage,
  wikiNamed,
  wikisFound,
} from "../src/lib/wiki-search.ts";

const TERM = /(?:[^\s"]|"[^"]*"?)+/g;
const at = (line: string, word: string) => ({
  indices: [line.indexOf(word), line.indexOf(word) + word.length] as [
    number,
    number,
  ],
});

void test("a wiki's search is of its words: qualifiers and regexes are a code search's", () => {
  const r = pagesQuery(
    'deploy* OR "roll back" repo:a/b path:docs/ /ro+ll/',
    TERM,
  );
  assert.equal(r.q, 'deploy* OR "roll back"');
  assert.deepEqual(r.ignored, ["repo:a/b", "path:docs/", "/ro+ll/"]);
  assert.equal(pagesQuery("repo:a/b", TERM).q, null);
});

void test("a passage reads as words, its match marked", () => {
  const line = "  - [ ] Fix the status read";
  assert.deepEqual(passage(line, [at(line, "status")]), [
    ["Fix the ", false],
    ["status", true],
    [" read", false],
  ]);
  assert.deepEqual(passage("## Releases", [{ indices: [3, 11] }]), [
    ["Releases", true],
  ]);
});

void test("a match in what opens the line is still shown", () => {
  assert.deepEqual(passage("## Releases", [{ indices: [0, 2] }]), [
    ["##", true],
    [" Releases", false],
  ]);
});

void test("a link is shown by its words", () => {
  const line = "- [[Architecture]]: the gazetteer, then [[On Call|who to ask]]";
  assert.deepEqual(passage(line, [at(line, "gazetteer")]), [
    ["Architecture: the ", false],
    ["gazetteer", true],
    [", then who to ask", false],
  ]);
  const named = "See [[Release Process]].";
  assert.deepEqual(passage(named, [at(named, "Release")]), [
    ["See ", false],
    ["Release", true],
    [" Process.", false],
  ]);
});

void test("a line reads without its Markdown, and its match stays marked", () => {
  const read = (line: string, word: string) =>
    passage(line, [at(line, word)])
      .map(([t, hit]) => (hit ? `<${t}>` : t))
      .join("");
  assert.equal(
    read("- [How agents sleep](How-agents-sleep)", "agents"),
    "How <agents> sleep",
  );
  assert.equal(
    read('**Say "asleep" [only](x.md "why") once.** Not *before*.', "once"),
    'Say "asleep" only <once>. Not before.',
  );
  assert.equal(
    read("put to sleep. See ![a chart](https://a.test/x_(1).png) now", "now"),
    "put to sleep. See a chart <now>",
  );
  // Code is shown as it's written, and a sum isn't emphasis.
  assert.equal(
    read("run `a ** b ** [[c]]` and 2*3*4 or x * y * z", "or"),
    "run a ** b ** [[c]] and 2*3*4 <or> x * y * z",
  );
  // Found only in a link's address: shown where it is.
  assert.equal(
    read("the [prices](https://a.test/pricing)", "pricing"),
    "the [prices](https://a.test/<pricing>)",
  );
});

void test("a long paragraph is shown around its first match", () => {
  const line = `${"before ".repeat(100)}needle ${"after ".repeat(100)}`;
  const p = passage(line, [at(line, "needle")]);
  const text = p.map(([t]) => t).join("");
  assert.ok(text.startsWith("… before") && text.endsWith("after …"), text);
  assert.ok(text.length < 250, String(text.length));
  assert.deepEqual(
    p.filter(([, hit]) => hit),
    [["needle", true]],
  );
});

void test("a line with no spaces is cut too, and keeps its match", () => {
  const line = `${"x".repeat(500)}needle${"y".repeat(500)}`;
  const p = passage(line, [at(line, "needle")]);
  assert.ok(p.some(([t, hit]) => hit && t === "needle"));
  assert.ok(p.map(([t]) => t).join("").length < 250);
});

void test("what's found is a page by its name, with the folder it's in, its lines as words", () => {
  const page = {
    name: "Release-Process",
    path: "ops/Release-Process.md",
    blob: "e".repeat(40),
    title: "Release Process",
    titleRanges: [],
    score: 1,
    lines: [
      {
        line: 4,
        text: "We **deployed** on Friday",
        ranges: [[5, 13]] as [number, number][],
        before: true,
        after: false,
      },
    ],
  };
  const r = pagesFound(
    { state: "current", truncated: false, total: 1, pages: [page] },
    "a/b.wiki",
  );
  assert.deepEqual(r.items, [
    {
      name: "Release-Process",
      title: "Release Process",
      folder: "ops",
      passages: [
        [
          ["… ", false],
          ["We ", false],
          ["deployed", true],
          [" on Friday", false],
        ],
      ],
    },
  ]);
  assert.equal(r.incomplete_results, false);
  assert.equal(r.unindexed, undefined);
  // Read for the first time: the wiki says it isn't ready, not that nothing matched.
  const first = pagesFound(
    { state: "new", truncated: false, total: 0, pages: [] },
    "a/b.wiki",
  );
  assert.deepEqual(first.unindexed, ["a/b.wiki"]);
  assert.equal(
    pagesFound(
      { state: "behind", truncated: false, total: 0, pages: [] },
      "a/b.wiki",
    ).incomplete_results,
    true,
  );
});

void test("across wikis, each page names its repository, links where the search says, and says its last edit", () => {
  const line = "Deploy the **kiosk** at dawn";
  const found = wikisFound({
    items: [
      {
        repository: {
          full_name: "geo/atlas",
          private: true,
          owner: { login: "geo", type: "Organization" },
        },
        name: "Release-Process",
        path: "ops/Release-Process.md",
        title: "Release Process",
        title_ranges: [],
        lines: [
          {
            line: 4,
            text: line,
            ranges: [[line.indexOf("kiosk"), line.indexOf("kiosk") + 5]],
            more: true,
          },
        ],
        page: "https://githost.example/geo/atlas/wiki/Release-Process",
        updated_at: "2026-12-19T10:00:00Z",
        updated_by: { login: "ada" },
      },
      {
        repository: {
          full_name: "mona/kiosk",
          private: false,
          owner: { login: "mona", type: "User" },
        },
        name: "Home",
        path: "Home.md",
        title: "Home",
        title_ranges: [],
        lines: [],
        page: "https://githost.example/mona/kiosk/wiki/Home",
        // Pushed with others: the time is the push's, so whose edit it was isn't known.
        updated_at: "2026-12-18T09:00:00Z",
        updated_by: null,
      },
    ],
    next: "c2",
    prev: null,
    ignored: [],
  });
  const [first, second] = found.items;
  assert.equal(first?.repo, "geo/atlas");
  assert.equal(first?.folder, "ops");
  assert.equal(
    first?.href,
    "https://githost.example/geo/atlas/wiki/Release-Process",
  );
  assert.deepEqual(first?.updated, {
    at: Date.parse("2026-12-19T10:00:00Z"),
    by: "ada",
  });
  // Read as words, its match marked, and "…" where the line goes on.
  assert.deepEqual(first?.passages[0], [
    ["Deploy the ", false],
    ["kiosk", true],
    [" at dawn", false],
    [" …", false],
  ]);
  // Without both the time and who, it says nothing of the edit.
  assert.equal(second?.updated, undefined);
  assert.deepEqual(second?.passages, []);
});

void test("a repo: in a search across wikis is that wiki's own search, with the other words", () => {
  assert.deepEqual(wikiNamed("deploy repo:geo/atlas kiosk"), {
    repo: "geo/atlas",
    q: "deploy kiosk",
  });
  assert.deepEqual(wikiNamed("repo:geo/atlas.wiki"), {
    repo: "geo/atlas",
    q: "",
  });
  assert.equal(wikiNamed("deploy user:geo"), null);
  assert.equal(wikiNamed("norepo:geo/atlas"), null);
});
