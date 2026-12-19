// A repository's wiki as its pages read it (lib/wiki.ts): routes, pages by name, links, the sidebar.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fits,
  nameProblem,
  renames,
  nameOfTitle,
  neighbors,
  otherFormats,
  pagesNav,
  renameLinks,
  resolveLink,
  routeOf,
  sidebarNav,
  WikiIndex,
  wikiLinks,
  wikiPath,
} from "../src/lib/wiki.ts";

const index = new WikiIndex([
  "Home.md",
  "Principles.md",
  "_Sidebar.md",
  "product/Product-Status.md",
  "product/Product-Plan.md",
  "design/notebooks/The-walk.md",
  "design/shot.png",
  "archive/Principles.md",
  "product/_Footer.md",
]);

void test("a page's URL is its name, Home the wiki's root", () => {
  assert.equal(wikiPath("acme/x"), "/acme/x/wiki");
  assert.equal(
    wikiPath("acme/x", "Product-Status"),
    "/acme/x/wiki/Product-Status",
  );
  assert.equal(wikiPath("acme/x", "Q&A"), "/acme/x/wiki/Q%26A");
  assert.equal(nameOfTitle("Mapping draft"), "Mapping-draft");
  assert.equal(nameOfTitle("product/Product-Status.md"), "Product-Status");
});

void test("routes: a page, its views, the wiki's own; anything else is none", () => {
  assert.deepEqual(routeOf(undefined), {
    name: "Home",
    view: "read",
    arg: undefined,
  });
  assert.deepEqual(routeOf("Product-Status"), {
    name: "Product-Status",
    view: "read",
    arg: undefined,
  });
  assert.deepEqual(routeOf("Product-Status/_edit"), {
    name: "Product-Status",
    view: "edit",
    arg: undefined,
  });
  assert.deepEqual(routeOf("Product-Status/_history"), {
    name: "Product-Status",
    view: "history",
    arg: undefined,
  });
  assert.deepEqual(routeOf("Product-Status/_compare/abc123"), {
    name: "Product-Status",
    view: "compare",
    arg: "abc123",
  });
  assert.deepEqual(routeOf("_history"), {
    name: "Home",
    view: "recent",
    arg: undefined,
  });
  assert.deepEqual(routeOf(`_compare/${"a".repeat(40)}`), {
    name: "Home",
    view: "change",
    arg: "a".repeat(40),
  });
  assert.equal(routeOf("_compare/abc123"), null);
  assert.equal(routeOf("_compare"), null);
  assert.deepEqual(routeOf("_new"), {
    name: "Home",
    view: "new",
    arg: undefined,
  });
  assert.deepEqual(routeOf("_pages"), {
    name: "Home",
    view: "pages",
    arg: undefined,
  });
  assert.deepEqual(routeOf("product/Product-Status.md"), {
    name: "Product-Status",
    view: "read",
    arg: undefined,
    moved: true,
  });
  assert.deepEqual(routeOf("Product-Status.md"), {
    name: "Product-Status",
    view: "read",
    arg: undefined,
    moved: true,
  });
  assert.equal(routeOf("product/_Footer"), null);
  assert.equal(routeOf("_Sidebar"), null);
});

void test("pages by name, wherever their files are; the one nearer the root wins a shared name", () => {
  assert.equal(index.fileOf("Product-Status"), "product/Product-Status.md");
  assert.equal(index.fileOf("Principles"), "Principles.md");
  assert.equal(index.fileOf("Not-yet"), "Not-yet.md");
  assert.equal(index.own.get("_Sidebar"), "_Sidebar.md");
  assert.equal(index.own.get("_Footer"), "product/_Footer.md");
  assert.deepEqual(index.names.sort(), [
    "Home",
    "Principles",
    "Product-Plan",
    "Product-Status",
    "The-walk",
  ]);
});

void test("[[links]] resolve by name, as GitHub's do", () => {
  assert.deepEqual(resolveLink("Product Status", index), {
    name: "Product-Status",
  });
  assert.deepEqual(resolveLink("the walk", index), { name: "The-walk" });
  assert.deepEqual(resolveLink("Mapping draft", index), {
    missing: "Mapping-draft",
  });
  assert.deepEqual(resolveLink("", index), { name: "Home" });
});

void test("[[links]] in rendered HTML, never inside code or a link", () => {
  const html =
    '<p>See [[Product Plan]] and [[Mapping draft|the draft]]. <code>[[Plan]]</code> <a href="/x">[[Plan]]</a></p>';
  const out = wikiLinks(html, { repo: "acme/x", index, canWrite: true });
  assert.match(
    out,
    /<a class="wk-link" href="\/acme\/x\/wiki\/Product-Plan">Product Plan<\/a>/,
  );
  assert.match(
    out,
    /<a class="wk-link wk-new" href="\/acme\/x\/wiki\/_new\?name=Mapping-draft" title="Not written yet: create it">the draft<\/a>/,
  );
  const read = wikiLinks(html, { repo: "acme/x", index, canWrite: false });
  assert.match(
    read,
    /<a class="wk-link wk-new" href="\/acme\/x\/wiki\/Mapping-draft" title="Not written yet">the draft<\/a>/,
  );
  assert.match(out, /<code>\[\[Plan\]\]<\/code>/);
  assert.match(out, /<a href="\/x">\[\[Plan\]\]<\/a>/);
});

void test("_Sidebar.md as navigation: headings group, links are entries, a nested list opens", () => {
  const src =
    "- [[Home]]\n- [[Principles]]\n\n### Projects\n\n- Product\n  - [[Product Status|Status]]\n  - [Plan](Product-Plan)\n- [Docs](https://example.com/docs)\n\nSome words.\n";
  const nav = sidebarNav(src, { repo: "acme/x", index, canWrite: true });
  assert.ok(nav !== undefined);
  assert.equal(nav.length, 2);
  assert.deepEqual(
    nav[0]?.items.map((i) => i.label),
    ["Home", "Principles"],
  );
  assert.equal(nav[1]?.label, "Projects");
  assert.deepEqual(
    nav[1].items.at(0)?.kids.map((k) => [k.label, k.name]),
    [
      ["Status", "Product-Status"],
      ["Plan", "Product-Plan"],
    ],
  );
  assert.equal(nav[1].items.at(1)?.href, "https://example.com/docs");
  assert.equal(
    sidebarNav("Just words.", { repo: "acme/x", index, canWrite: true }),
    undefined,
  );
  const missing = (canWrite: boolean) =>
    sidebarNav("- [[Not there]]", { repo: "acme/x", index, canWrite })?.[0]
      ?.items[0]?.href;
  assert.equal(missing(true), "/acme/x/wiki/_new?name=Not-there");
  assert.equal(missing(false), "/acme/x/wiki/Not-there");
  const { prev, next } = neighbors(nav, "Product-Status");
  assert.equal(prev?.label, "Principles");
  assert.equal(next?.label, "Plan");
});

void test("no sidebar: Home, then every page by title", () => {
  const nav = pagesNav(index, "acme/x");
  assert.deepEqual(
    nav[0]?.items.map((i) => i.label),
    ["Home", "Principles", "Product Plan", "Product Status", "The walk"],
  );
});

void test("the sidebar's and footer's own addresses: written and recorded like a page, read on Home", () => {
  assert.equal(routeOf("_Sidebar/_edit")?.view, "edit");
  assert.equal(routeOf("_Footer/_history")?.view, "history");
  assert.equal(routeOf("_Sidebar"), null);
  assert.equal(routeOf("_Other/_edit"), null);
  assert.equal(wikiPath("acme/x", "_Sidebar"), "/acme/x/wiki");
});

void test("a renamed page's links give its new name, and no other link changes", () => {
  assert.equal(
    renameLinks(
      "- [[Product Status]]\n- [[Product-Status|Status]]\n- [[Product Plan]]\n- [s](product/Product-Status.md#now)\n- [x](https://a.test/Product-Status)\n- [y](Product-Status)\n",
      "Product-Status",
      "Where-We-Are",
    ),
    "- [[Where We Are]]\n- [[Where We Are|Status]]\n- [[Product Plan]]\n- [s](product/Where-We-Are.md#now)\n- [x](https://a.test/Product-Status)\n- [y](Where-We-Are)\n",
  );
});

void test("a page's name is measured as its file's, in bytes", () => {
  assert.equal(fits("a".repeat(252)), true);
  assert.equal(fits("a".repeat(253)), false);
  assert.equal(fits("\u9801".repeat(84)), true);
  assert.equal(fits("\u9801".repeat(85)), false);
});

void test("pages in formats githost doesn't show are named, images and data aren't", () => {
  assert.deepEqual(
    otherFormats(["Home.md", "Old.textile", "a/B.mediawiki", "x.png", "d.csv"]),
    ["Old.textile", "a/B.mediawiki"],
  );
});

void test("a title that leaves no name for the page's file is refused, new or renamed", () => {
  for (const title of ["", "  ", ".md", " .MD "])
    assert.equal(nameProblem(title), "Give the page a title.", title);
  // A rename is checked only when it is one, so `.md` has to count as another name.
  assert.equal(renames("Plan", ".md"), true);
  assert.equal(nameProblem("Plan.md"), undefined);
  assert.equal(nameProblem("a".repeat(253)), "That title is too long.");
  assert.equal(renames("Plan", "a".repeat(253)), true);
});
