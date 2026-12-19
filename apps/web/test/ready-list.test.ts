// The one Ready for you list (lib/ready-list.ts readyList), Home's whole and /agents' narrowed: what waits
// longest first, each item once, and each from an agent by its id, so a page
// narrows it by a filter and never by another rule.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readyList, type ReadyInputs } from "../src/lib/ready-list.ts";
import type { Listed } from "../src/lib/reviews/read.ts";

const ME = 1;
const AGENT = 2 ** 40 + 5;
const PERSON = 9;

const entry = (
  number: number,
  authorId: number,
  o: Partial<Listed> = {},
): Listed => ({
  repoId: 7,
  number,
  kind: "pull",
  state: "open",
  title: `Change ${String(number)}`,
  authorId,
  involved: [],
  createdAt: 1,
  updatedAt: 100,
  closedAt: null,
  mergedAt: null,
  comments: 0,
  pull: {
    baseRef: "refs/heads/main",
    draft: false,
    reviewState: "none",
    mergeable: "clean",
    waitingOn: { kind: "reviewers", accounts: [] },
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    revision: 1,
    failingRequired: [],
    failingUrls: [],
    checks: null,
    myVerdict: null,
  },
  queue: null,
  labels: [],
  role: "write",
  waitingSince: 50,
  ...o,
});
const list = (i: Partial<ReadyInputs>) =>
  readyList({
    open: [],
    requested: [],
    mentioned: [],
    viewer: ME,
    answersFor: new Set([AGENT]),
    ...i,
  });
const brief = (items: ReturnType<typeof list>) =>
  items.map((x) => `${x.kind} #${String(x.entry.number)}`);

void test("what asks them by name first, a mention or a review requested of them, then the longest waiting", () => {
  const review = entry(6, AGENT, { waitingSince: 90 });
  const requested = {
    ...review,
    pull: {
      ...review.pull!,
      waitingOn: { kind: "reviewers" as const, accounts: [ME] },
    },
  };
  const got = list({
    requested: [requested],
    open: [
      entry(3, AGENT, { waitingSince: 80 }),
      entry(4, AGENT, { waitingSince: 20 }),
    ],
    mentioned: [entry(5, PERSON, { kind: "issue", pull: null, updatedAt: 60 })],
  });
  assert.deepEqual(brief(got), [
    "mention #5",
    "review #6",
    "review #4",
    "review #3",
  ]);
});

void test("a pull request that requests, mentions and is open to them shows once", () => {
  const e = entry(3, AGENT);
  assert.deepEqual(brief(list({ open: [e], requested: [e], mentioned: [e] })), [
    "review #3",
  ]);
});

void test("one in the merge queue is no one's move; their own words don't mention them", () => {
  const queue = { position: 1, state: "queued" as const, enqueuedAt: 1 };
  assert.deepEqual(list({ open: [entry(3, AGENT, { queue })] }), []);
  assert.deepEqual(list({ mentioned: [entry(5, ME)] }), []);
});

void test("an item carries the agent it's from, and none for a person's", () => {
  const named = entry(6, PERSON);
  const pull = {
    ...named.pull!,
    waitingOn: { kind: "reviewers" as const, accounts: [ME] },
  };
  const got = list({
    open: [entry(3, AGENT, { waitingSince: 1 }), { ...named, pull }],
  });
  assert.deepEqual(
    got.map((x) => x.agentId),
    [null, AGENT],
  );
});
