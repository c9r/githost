// GitHub's compare URL (`/compare/<base>...<head>`), as the API's html_url gives it, read into the
// compare page's base and head.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compareSpec } from "../src/lib/compare-spec.ts";

void test("three dots divide base from head, slashes and dots staying in the names", () => {
  assert.deepEqual(compareSpec("main...docs/folding"), {
    base: "main",
    head: "docs/folding",
  });
  assert.deepEqual(compareSpec("v1.0...agents/builder-1/csv"), {
    base: "v1.0",
    head: "agents/builder-1/csv",
  });
  assert.deepEqual(compareSpec("a".repeat(40) + "..." + "b".repeat(40)), {
    base: "a".repeat(40),
    head: "b".repeat(40),
  });
});

void test("two dots read as three, and a head alone compares with the default branch", () => {
  assert.deepEqual(compareSpec("main..dev"), { base: "main", head: "dev" });
  assert.deepEqual(compareSpec("docs/folding"), {
    base: null,
    head: "docs/folding",
  });
});

void test("an empty side, an empty spec and a diff or patch download aren't a comparison", () => {
  assert.equal(compareSpec(""), null);
  assert.equal(compareSpec("...dev"), null);
  assert.equal(compareSpec("main..."), null);
  assert.equal(compareSpec("main...dev.diff"), null);
  assert.equal(compareSpec("main...dev.patch"), null);
});
