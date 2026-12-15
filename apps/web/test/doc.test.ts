// A Markdown file read as a document (lib/doc.ts): front matter as facts, the outline, the title split.
import { test } from "node:test";
import assert from "node:assert/strict";
import { factLabel, frontMatter, outline, splitTitle } from "../src/lib/doc.ts";

void test("front matter: whatever keys a writer gives, as facts", () => {
  const src =
    '---\nname: status-writer\ndescription: "When a status needs its first lines rewritten"\nowners: [planner, ines]\nreviewed_by:\n  - rhea\n  - builder-7\nlink: https://example.com/x\n---\n\n# Title\n';
  assert.deepEqual(frontMatter(src), [
    { key: "name", value: "status-writer" },
    {
      key: "description",
      value: "When a status needs its first lines rewritten",
    },
    { key: "owners", value: ["planner", "ines"] },
    { key: "reviewed_by", value: ["rhea", "builder-7"] },
    { key: "link", value: "https://example.com/x" },
  ]);
  assert.equal(factLabel("reviewed_by"), "Reviewed by");
});

void test("no front matter: a rule later on, or none at all", () => {
  assert.equal(frontMatter("# Title\n\n---\n\nmore\n"), null);
  assert.equal(frontMatter(null), null);
  assert.equal(frontMatter("---\nnot closed\n"), null);
});

void test("a block scalar and nested keys stay text", () => {
  assert.deepEqual(
    frontMatter(
      "---\nsummary: >\n  two lines\n  of text\nmeta:\n  a: 1\n---\n",
    ),
    [
      { key: "summary", value: "two lines of text" },
      { key: "meta", value: "a: 1" },
    ],
  );
});

void test("outline: h2s to h4s with the engine's ids, text without tags", () => {
  const html =
    '<h1 id="user-content-t">T</h1><h2 id="user-content-a">A &amp; <code>b</code></h2><p>x</p><h3 id="user-content-c">C</h3><h4 id="user-content-d">D</h4><h5 id="user-content-e">E</h5>';
  assert.deepEqual(outline(html), [
    {
      level: 2,
      id: "user-content-a",
      text: "A & b",
      parts: [
        { text: "A & ", code: false },
        { text: "b", code: true },
      ],
    },
    {
      level: 3,
      id: "user-content-c",
      text: "C",
      parts: [{ text: "C", code: false }],
    },
    {
      level: 4,
      id: "user-content-d",
      text: "D",
      parts: [{ text: "D", code: false }],
    },
  ]);
});

void test("the title splits off, and tables scroll in a named region", () => {
  const { title, rest } = splitTitle(
    '<h1 id="user-content-t">T</h1>\n<p>x</p><table><tr><td>1</td></tr></table>',
  );
  assert.equal(title, '<h1 id="user-content-t">T</h1>');
  assert.match(
    rest,
    /<div class="doc-table" tabindex="0" role="region" aria-label="Table"><table>.*<\/table><\/div>/,
  );
  assert.equal(splitTitle("<p>no title</p>").title, null);
});
