// lib/search/issue-query.ts: a search's qualifiers as repo's reviews read takes them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { issueQuery } from "../src/lib/search/issue-query.ts";

const involved = { filter: "involved", kind: null, state: "all" } as const;

void test("words go to the titles; nothing typed searches nothing", () => {
  assert.deepEqual(issueQuery("quoted  fields", involved), {
    words: "quoted fields",
    state: "all",
    kind: null,
    filter: "involved",
    merged: false,
    ignored: [],
  });
  assert.equal(issueQuery("", involved).words, null);
});

void test("is:, author:@me and involves:@me narrow the read", () => {
  const q = issueQuery("is:open is:pr author:@me parse", involved);
  assert.equal(q.state, "open");
  assert.equal(q.kind, "pull");
  assert.equal(q.filter, "authored");
  assert.equal(q.words, "parse");
  assert.equal(issueQuery("IS:Issue", involved).kind, "issue");
});

void test("is:merged asks closed pull requests and keeps only the merged", () => {
  const q = issueQuery("is:merged", {
    filter: "all",
    kind: null,
    state: "all",
  });
  assert.equal(q.state, "closed");
  assert.equal(q.kind, "pull");
  assert.equal(q.merged, true);
  assert.equal(issueQuery("is:closed", involved).merged, false);
});

void test("other qualifiers are searched without, as typed", () => {
  const q = issueQuery("label:bug quoted author:grace", involved);
  assert.deepEqual(q.ignored, ["label:bug", "author:grace"]);
  assert.equal(q.words, "quoted");
  assert.equal(q.filter, "involved");
});
