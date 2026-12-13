// What Activity leaves out: a merge queue's working branches are githost's plumbing, not anyone's work
// (lib/feed.ts shown() and the home and agents pages use this).
import { test } from "node:test";
import assert from "node:assert/strict";
import { queueRef } from "../src/lib/queueref.ts";

void test("a merge queue's branch, with or without refs/heads/", () => {
  assert.equal(
    queueRef("refs/heads/gh-readonly-queue/main/pr-4-" + "a".repeat(40)),
    true,
  );
  assert.equal(
    queueRef("gh-readonly-queue/stable/pr-12-" + "b".repeat(40)),
    true,
  );
});

void test("not a queue branch: the base, look-alikes, tags, nothing", () => {
  for (const r of [
    "refs/heads/main",
    "refs/heads/gh-readonly-queued",
    "refs/heads/fix/gh-readonly-queue/x",
    "refs/tags/gh-readonly-queue/v1",
    undefined,
  ])
    assert.equal(queueRef(r), false, String(r));
});
