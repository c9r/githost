// A pull request on Home (lib/home/row.ts): where it stands in the merge queue, and its checks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { homeRow } from "../src/lib/home/row.ts";
import type { ReviewRow } from "../src/lib/reviews/read.ts";

type Entry = ReviewRow["entry"];
type Pull = NonNullable<Entry["pull"]>;

function row(over: Partial<Entry>, pull: Partial<Pull> = {}): ReviewRow {
  return {
    entry: {
      repoId: 7,
      number: 18,
      kind: "pull",
      state: "open",
      title: "Trim the footer",
      authorId: 2,
      involved: [],
      createdAt: 1,
      updatedAt: 2,
      closedAt: null,
      mergedAt: null,
      comments: 0,
      queue: null,
      labels: [],
      role: "admin",
      waitingSince: 1,
      pull: {
        baseRef: "main",
        draft: false,
        reviewState: "approved",
        mergeable: "clean",
        waitingOn: { kind: "author", accounts: [2] },
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        revision: 1,
        failingRequired: [],
        failingUrls: [],
        checks: null,
        myVerdict: null,
        ...pull,
      },
      ...over,
    },
    repo: "geo/atlas",
    author: { name: "geo/builder", kind: "agent", forWhom: "ada" },
    waitingOn: null,
  };
}

void test("a queued pull request says so, with its place; out of the queue, it says nothing", () => {
  assert.deepEqual(
    homeRow(row({ queue: { position: 2, state: "building", enqueuedAt: 5 } }))
      ?.queue,
    { position: 2, state: "building" },
  );
  assert.equal(homeRow(row({}))?.queue, null);
});

void test("checks roll up, and a failing required one is named and linked only to the web", () => {
  assert.equal(homeRow(row({}))?.checks, null);
  assert.deepEqual(homeRow(row({}, { checks: "passing" }))?.checks, {
    state: "passing",
    failing: [],
  });
  assert.deepEqual(
    homeRow(
      row(
        {},
        {
          checks: "failing",
          failingRequired: ["lint", "ci"],
          failingUrls: ["https://ci.example/1", "javascript:alert(1)"],
        },
      ),
    )?.checks,
    {
      state: "failing",
      failing: [
        { name: "lint", required: true, url: "https://ci.example/1" },
        { name: "ci", required: true, url: null },
      ],
    },
  );
});
