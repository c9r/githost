// A status is just text (lib/status-refs.ts): what it names is linked as a comment's is, and
// nothing that only looks like a reference is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { namesIssue, statusParts } from "../src/lib/status-refs.ts";

void test("links owner/name#12, #12 in the indexed issue's repository, and @mentions", () => {
  assert.deepEqual(
    statusParts(
      "On githost/program#344 with @githost/lead and @mona, then #9.",
      "githost/githost",
    ),
    [
      { text: "On " },
      { text: "githost/program#344", href: "/githost/program/issues/344" },
      { text: " with " },
      { text: "@githost/lead", href: "/agents/githost/lead" },
      { text: " and " },
      { text: "@mona", href: "/mona" },
      { text: ", then " },
      { text: "#9", href: "/githost/githost/issues/9" },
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
  assert.equal(namesIssue("Landing #344 now", 344), true);
  assert.equal(namesIssue("Landing #3441 now", 344), false);
});
