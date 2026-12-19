// lib/repo/file-names.ts: what a file's name settles in the editor.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isMarkdown, offeredMessage } from "../src/lib/repo/file-names.ts";

void test("a Markdown file is one by its ending, whatever its case", () => {
  for (const n of ["a.md", "docs/A.MD", "b.markdown", " c.md "])
    assert.ok(isMarkdown(n), n);
  for (const n of ["", "md", "a.mdx", "a.md.txt"]) assert.ok(!isMarkdown(n), n);
});

void test("the message offered names the file: created, updated or renamed", () => {
  assert.equal(offeredMessage("", "docs", ""), "Create new file");
  assert.equal(
    offeredMessage("", "docs", "pilots/rota.md"),
    "Create docs/pilots/rota.md",
  );
  assert.equal(offeredMessage("", "", "rota.md"), "Create rota.md");
  assert.equal(offeredMessage("docs/a.md", "docs", "a.md"), "Update docs/a.md");
  assert.equal(offeredMessage("docs/a.md", "docs", ""), "Update docs/a.md");
  assert.equal(
    offeredMessage("docs/a.md", "docs", "b.md"),
    "Rename docs/a.md to docs/b.md",
  );
});
