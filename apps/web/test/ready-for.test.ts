// Ready for you, by one rule for Home and /agents (lib/ready-list.ts readyFor): nothing in the
// way (no draft, conflict or failing required check; not the author's move; no verdict of the
// viewer's on it as it is; they may write), and theirs to take up (its waiting-on names them, or
// it's by an agent they answer for). Merge where it waits on a merger.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Listed } from "../src/lib/reviews/read.ts";
import { readyFor } from "../src/lib/ready-list.ts";

const ME = 1;
const AGENT = 2 ** 40 + 5;
const STRANGER = 9;

type Pull = NonNullable<Listed["pull"]>;
const pull = (p: Partial<Pull> = {}): Pull => ({
  baseRef: "main",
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
  checks: "passing",
  myVerdict: null,
  ...p,
});
const entry = (
  authorId: number,
  p: Partial<Pull> = {},
  role: Listed["role"] = "write",
): Listed => ({
  repoId: 7,
  number: 3,
  kind: "pull",
  state: "open",
  title: "Turn lint on",
  authorId,
  involved: [],
  createdAt: 1,
  updatedAt: 2,
  closedAt: null,
  mergedAt: null,
  comments: 0,
  pull: pull(p),
  queue: null,
  labels: [],
  role,
  waitingSince: 1,
});
const mine = new Set([AGENT]);

void test("an agent's pull request they answer for, waiting on review, is ready for them to review", () => {
  assert.equal(readyFor(entry(AGENT), ME, mine), "review");
});

void test("approved and waiting on a merger: merge", () => {
  assert.equal(
    readyFor(
      entry(AGENT, {
        reviewState: "approved",
        waitingOn: { kind: "merger", accounts: [ME] },
      }),
      ME,
      mine,
    ),
    "merge",
  );
});

void test("a stranger's pull request is theirs only where its waiting-on names them", () => {
  assert.equal(readyFor(entry(STRANGER), ME, mine), null);
  assert.equal(
    readyFor(
      entry(STRANGER, { waitingOn: { kind: "reviewers", accounts: [ME] } }),
      ME,
      mine,
    ),
    "review",
  );
});

void test("a draft, a conflict or a failing required check is its author's to see to", () => {
  assert.equal(readyFor(entry(AGENT, { draft: true }), ME, mine), null);
  assert.equal(
    readyFor(entry(AGENT, { mergeable: "conflicting" }), ME, mine),
    null,
  );
  assert.equal(
    readyFor(
      entry(AGENT, { failingRequired: ["lint"], checks: "failing" }),
      ME,
      mine,
    ),
    null,
  );
  assert.equal(
    readyFor(
      entry(AGENT, { waitingOn: { kind: "author", accounts: [AGENT] } }),
      ME,
      mine,
    ),
    null,
  );
});

void test("not when they've given a verdict on it as it is, can't write there, or wrote it", () => {
  assert.equal(
    readyFor(
      entry(AGENT, { myVerdict: { state: "approved", current: true } }),
      ME,
      mine,
    ),
    null,
  );
  assert.equal(
    readyFor(
      entry(AGENT, { myVerdict: { state: "approved", current: false } }),
      ME,
      mine,
    ),
    "review",
  );
  // Their approval is what made it wait on a merger: it's theirs to merge now.
  assert.equal(
    readyFor(
      entry(AGENT, {
        myVerdict: { state: "approved", current: true },
        waitingOn: { kind: "merger", accounts: [ME] },
      }),
      ME,
      mine,
    ),
    "merge",
  );
  assert.equal(readyFor(entry(AGENT, {}, "read"), ME, mine), null);
  assert.equal(
    readyFor(
      entry(ME, { waitingOn: { kind: "reviewers", accounts: [ME] } }),
      ME,
      mine,
    ),
    null,
  );
  assert.equal(readyFor(entry(AGENT), null, mine), null);
});
