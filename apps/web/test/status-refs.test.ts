// A status is just text (lib/status-refs.ts): what it names is linked as a comment's is, and
// nothing that only looks like a reference is.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  shortRef,
  partsBetween,
  statusLinks,
  statusParts,
  statusRefs,
  type RefNow,
  type RefsNow,
} from "../src/lib/status-refs.ts";

void test("links owner/name#12, #12 in the indexed issue's repository, and @mentions", () => {
  assert.deepEqual(
    statusParts(
      "On #9 with @githost/lead and @mona, then githost/program#344.",
      "githost/githost",
    ),
    [
      { text: "On " },
      { text: "#9", href: "/githost/githost/issues/9" },
      { text: " with " },
      { text: "@githost/lead", href: "/agents/githost/lead" },
      { text: " and " },
      { text: "@mona", href: "/mona" },
      { text: ", then " },
      { text: "githost/program#344", href: "/githost/program/issues/344" },
      { text: "." },
    ],
  );
  assert.deepEqual(statusParts("Reading acceptance/stand:issues/ferry.md."), [
    { text: "Reading " },
    {
      text: "acceptance/stand:issues/ferry.md",
      href: "/acceptance/stand/issues/ferry.md",
    },
    { text: "." },
  ]);
});

void test("leaves #12 alone without a repository, and what's inside a word, a path, a URL or an address", () => {
  const text = "#9 in C#, a/b/c#4, https://x.dev/a#3 and mona@example.com";
  assert.deepEqual(statusParts(text), [{ text }]);
});

void test("a #12 alone after another repository's issue stays words: which repository it's in isn't known", () => {
  assert.deepEqual(
    statusParts("On githost/program#344, then #9.", "githost/program"),
    [
      { text: "On " },
      { text: "githost/program#344", href: "/githost/program/issues/344" },
      { text: ", then #9." },
    ],
  );
});

const now = (title: string, rest: Partial<RefNow> = {}): RefNow => ({
  repo: "ada/maps",
  title,
  isPull: false,
  state: "open",
  ...rest,
});

void test("what's hidden and what isn't there read alike: words, and no row", () => {
  const said = {
    text: "ada/secret#1 and ada/maps#99, after ada/maps#2",
    issue: null,
  };
  const links: RefsNow = new Map([
    ["ada/secret#1", null],
    ["ada/maps#99", null],
    ["ada/maps#2", now("Draw the roads", { isPull: true, state: "merged" })],
  ]);
  assert.deepEqual(statusParts(said.text, null, links), [
    { text: "ada/secret#1 and ada/maps#99, after " },
    { text: "ada/maps#2", href: "/ada/maps/issues/2" },
  ]);
  assert.deepEqual(statusLinks(said, links), [
    {
      href: "/ada/maps/issues/2",
      repo: "ada/maps",
      short: "#2",
      now: now("Draw the roads", { isPull: true, state: "merged" }),
    },
  ]);
});

void test("each is listed once, the issue it's indexed by too when its words don't name it, by the repository's name now", () => {
  const said = {
    text: "ada/old#2, and Ada/Old#2 again",
    issue: { repo: "ada/maps", path: "issues/roads.md" },
  };
  assert.equal(statusRefs(said).length, 2);
  assert.deepEqual(
    statusLinks(
      said,
      new Map([
        ["ada/old#2", now("Draw the roads")],
        ["ada/maps:issues/roads.md", now("Roads")],
      ]),
    ).map((l) => [l.href, l.repo + l.short]),
    [
      ["/ada/maps/issues/2", "ada/maps#2"],
      ["/ada/maps/issues/roads.md", "ada/maps roads.md"],
    ],
  );
  // Not looked up: the words link it, so only the one they don't name has a row.
  assert.deepEqual(
    statusLinks(said, new Map()).map((l) => [l.repo + l.short, l.now]),
    [["ada/maps roads.md", null]],
  );
});

void test("a status drawn in two parts keeps every word and every link, once", () => {
  const text = "Merged geo/atlas#12, as asked. Next is #9 with @mona.";
  const parts = statusParts(text, "geo/atlas");
  const said = (from: number, to: number) =>
    partsBetween(parts, from, to)
      .map((p) => p.text)
      .join("");
  for (let cut = 0; cut <= text.length; cut++)
    assert.equal(said(0, cut) + said(cut, text.length), text, String(cut));
  assert.deepEqual(partsBetween(parts, 0, 30), [
    { text: "Merged " },
    { text: "geo/atlas#12", href: "/geo/atlas/issues/12" },
    { text: ", as asked." },
  ]);
});

void test("a repository's own page shortens its own references, and no other's", () => {
  assert.equal(shortRef("ada/maps#12", "Ada/Maps"), "#12");
  assert.equal(shortRef("ada/maps-old#12", "ada/maps"), "ada/maps-old#12");
  assert.equal(shortRef("bo/tiles#3", "ada/maps"), "bo/tiles#3");
  assert.equal(shortRef("#12", "ada/maps"), "#12");
  assert.equal(shortRef("ada/maps#12", undefined), "ada/maps#12");
});
