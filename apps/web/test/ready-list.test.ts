// The one Ready for you list (lib/ready-list.ts readyList), Home's whole and /agents' narrowed: what waits
// longest first, each item once, and each from an agent by its id, so a page
// narrows it by a filter and never by another rule.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isYours,
  readyList,
  readyOrder,
  readyTier,
  threadKind,
  wrong,
  type ReadyInputs,
} from "../src/lib/ready-list.ts";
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

void test("one order for every page: gone wrong, then asked by name, then what agents wait on", () => {
  const t = (reason: string, type = "PullRequest", repository: unknown = {}) =>
    threadKind({ reason, subject: { type }, repository });
  assert.equal(t("account", "Incident", null), "incident");
  assert.equal(t("account", "Notice", null), "failure");
  assert.equal(t("budget", "AccountNotice", null), "failure");
  assert.equal(t("ci_activity", "CheckSuite"), "build");
  assert.equal(t("review_requested"), "review");
  assert.equal(t("team_mention"), "mention");
  assert.equal(t("invitation", "RepositoryInvitation"), "ask");
  assert.deepEqual(
    (["incident", "failure", "build", "review", "merge"] as const).map(wrong),
    [true, true, true, false, false],
  );
  const lines = [
    { name: "merge", tier: readyTier("merge", false), since: 1 },
    { name: "asked", tier: readyTier("review", true), since: 3 },
    { name: "build", tier: readyTier("build", false), since: 9 },
    { name: "failure", tier: readyTier("failure", false), since: 2 },
    { name: "incident", tier: readyTier("incident", false), since: 10 },
  ];
  assert.deepEqual(
    lines.sort(readyOrder).map((l) => l.name),
    ["incident", "failure", "build", "asked", "merge"],
  );
});

void test("an agent is yours when its owner is you or one of your organizations, in any case", () => {
  const own = new Set(["ada", "atlas"]);
  assert.equal(isYours("Atlas", own), true);
  assert.equal(isYours("harbor", own), false);
  assert.equal(isYours(undefined, own), false);
});
