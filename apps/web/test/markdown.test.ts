// unwrap (src/lib/markdown.ts): a message wrapped by hand at a column reflows to the reader's
// width; lists, quotes, headings, tables, hard breaks and fenced code keep their lines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { unwrap } from "../src/lib/markdown.ts";

void test("a paragraph's line breaks become spaces; a blank line still parts paragraphs", () => {
  assert.equal(
    unwrap(
      "The hit rate went\nfrom 62% to 91%.\n\nWhich do you want?\nPurge or leave?",
    ),
    "The hit rate went from 62% to 91%.\n\nWhich do you want? Purge or leave?",
  );
});

void test("list items, quotes, headings and table rows keep their own lines", () => {
  const t =
    "Options:\n- purge on delete\n- leave it\n1. first\n2) second\n> quoted\n# Head\n| a | b |";
  assert.equal(unwrap(t), t);
});

void test("a hard break (two spaces or a backslash) stays", () => {
  assert.equal(unwrap("one  \ntwo\\\nthree\nfour"), "one  \ntwo\\\nthree four");
});

void test("fenced code is left exactly as written", () => {
  const t =
    "Set it:\n```\ncache.ttl = 3600\ncache.max = 10\n```\nthen\nrestart.";
  assert.equal(
    unwrap(t),
    "Set it:\n```\ncache.ttl = 3600\ncache.max = 10\n```\nthen restart.",
  );
});

void test("Windows line ends unwrap too", () => {
  assert.equal(unwrap("a\r\nb"), "a b");
});
