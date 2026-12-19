import assert from "node:assert/strict";
import { test } from "node:test";
import { diffOf, proseDiff } from "../src/lib/prose-diff.ts";

const plain = (h: string | undefined) =>
  (h ?? "").replace(/<span class="sr-only">[^<]*<\/span>/g, "");

void test("a few words changed are marked in place", () => {
  assert.equal(
    plain(
      proseDiff("<p>The parser is quick.</p>", "<p>The parser is slow.</p>"),
    ),
    '<div class="wk-changed"><p>The parser is <del>quick.</del><ins>slow.</ins></p></div>',
  );
});

void test("a paragraph rewritten is struck, with the new one whole", () => {
  assert.equal(
    plain(proseDiff('<h2 id="a">One two</h2>', '<h2 id="b">Three four</h2>')),
    '<div class="wk-was"><del><h2>One two</h2></del></div><div class="wk-now"><ins><h2 id="b">Three four</h2></ins></div>',
  );
});

void test("a list changes by its items, and stays one list", () => {
  assert.equal(
    plain(
      proseDiff(
        "<ul>\n<li>one</li>\n<li>two</li>\n</ul>",
        "<ul>\n<li>one</li>\n<li>two</li>\n<li>three</li>\n</ul>",
      ),
    ),
    '<ul><li>one</li><li>two</li><li class="wk-now"><ins>three</ins></li></ul>',
  );
});

void test("what's far from a change is folded; nothing changed is undefined", () => {
  const ps = (last: string) =>
    ["a", "b", "c", "d", last].map((t) => `<p>${t}</p>`).join("\n");
  const out = proseDiff(ps("e"), ps("f"));
  assert.match(
    out ?? "",
    /^<details class="wk-fold-ctx"><summary>3 blocks unchanged<\/summary><p>a<\/p><p>b<\/p><p>c<\/p><\/details><p>d<\/p>/,
  );
  assert.equal(proseDiff(ps("e"), ps("e")), undefined);
});

void test("markup inside words, attributes holding >, and void elements keep their nesting", () => {
  const a =
    '<p>See <a href="/x" title="a > b">the <b>old</b> page</a><br>now please.</p>';
  const b =
    '<p>See <a href="/x" title="a > b">the <b>new</b> page</a><br>now please.</p>';
  assert.equal(
    proseDiff(a, b),
    '<div class="wk-changed"><p>See <a href="/x" title="a > b">the <b><del>old</del><ins>new</ins></b> page</a><br>now please.</p></div>',
  );
});

void test("a page started, and one emptied", () => {
  assert.match(proseDiff("", "<p>Hi</p>") ?? "", /wk-now/);
  assert.match(proseDiff("<p>Hi</p>", "") ?? "", /wk-was/);
});

void test("past its bound the middle is replaced whole, its ends kept", () => {
  const a = [
    "x",
    ...Array.from({ length: 1500 }, (_, i) => `a${String(i)}`),
    "y",
  ];
  const b = [
    "x",
    ...Array.from({ length: 1500 }, (_, i) => `b${String(i)}`),
    "y",
  ];
  const ops = diffOf(a, b, (s) => s);
  assert.equal(ops.length, 3002);
  assert.deepEqual([ops[0]?.kind, ops.at(-1)?.kind], ["same", "same"]);
});
