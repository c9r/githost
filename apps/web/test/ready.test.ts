// Which pull requests are ready for a person (lib/reviews/ready.ts): one rule for Home and /agents
// (design-head on program#393). A scratch repository's pull request nobody asked about is never one.
import { test } from "node:test";
import assert from "node:assert/strict";
import type * as ReadsClient from "@githost/repo/reads";
import {
  newestFirst,
  readyFor,
  type ReadyEntry,
} from "../src/lib/reviews/ready.ts";

type Listed = ReadsClient.ReviewsAnswer["reviews"][number];
type Pull = NonNullable<ReadyEntry["pull"]>;
type Entry = ReadyEntry & Pick<Listed, "updatedAt">;

const ME = 101;
const MINE = 5001; // an agent I answer for
const OTHER = 6001; // somebody else's agent

/** An open, clean pull request by `authorId`, waiting on `waitingOn`, in a repository I write to. */
function entry(
  authorId: number,
  waitingOn: Pull["waitingOn"],
  more: {
    pull?: Partial<Pull>;
    role?: Listed["role"];
    queued?: boolean;
    state?: Listed["state"];
    updatedAt?: number;
  } = {},
): Entry {
  const pull: Pull = {
    draft: false,
    mergeable: "clean",
    failingRequired: [],
    myVerdict: null,
    waitingOn,
    ...more.pull,
  };
  return {
    authorId,
    state: more.state ?? "open",
    role: more.role ?? "write",
    queue:
      more.queued === true
        ? { position: 1, state: "queued", enqueuedAt: 0 }
        : null,
    updatedAt: more.updatedAt ?? 0,
    pull,
  };
}

const answers = (id: number): boolean => id === MINE;
const GONE = 7001; // a retired agent
const here = (id: number): boolean => id !== GONE;
const why = (e: Entry) => readyFor(e, ME, answers, here);

void test("ready: named by waiting-on, an agent's of mine waiting on review, or approved and mine to merge", () => {
  assert.equal(
    why(entry(OTHER, { kind: "reviewers", accounts: [ME] })),
    "named",
  );
  assert.equal(why(entry(MINE, { kind: "reviewers", accounts: [] })), "theirs");
  assert.equal(why(entry(OTHER, { kind: "merger", accounts: [7] })), "merge");
  // An approver merges what they approved: their own current verdict doesn't hide it.
  assert.equal(
    why(
      entry(
        OTHER,
        { kind: "merger", accounts: [ME] },
        { pull: { myVerdict: { state: "approved", current: true } } },
      ),
    ),
    "merge",
  );
});

void test("not ready: a scratch trial nobody asked about, and anything in the way", () => {
  // Somebody else's agent, nobody asked: the scratch repositories' case.
  assert.equal(why(entry(OTHER, { kind: "reviewers", accounts: [] })), null);
  assert.equal(why(entry(MINE, { kind: "author", accounts: [MINE] })), null);
  // Approved, but I can't merge it.
  assert.equal(
    why(entry(OTHER, { kind: "merger", accounts: [7] }, { role: "read" })),
    null,
  );
  const asked = { kind: "reviewers", accounts: [ME] } as const;
  for (const more of [
    { pull: { draft: true } },
    { pull: { mergeable: "conflicting" } },
    { pull: { failingRequired: ["build"] } },
    { pull: { myVerdict: { state: "approved", current: true } } },
    { queued: true },
    { state: "closed" },
  ] as const)
    assert.equal(why(entry(OTHER, asked, more)), null, JSON.stringify(more));
  // My own, and signed out.
  assert.equal(why(entry(ME, asked)), null);
  assert.equal(readyFor(entry(OTHER, asked), null, answers, here), null);
  // A retired or revoked agent's pull request reaches nobody, asked or approved.
  assert.equal(why(entry(GONE, asked)), null);
  assert.equal(why(entry(GONE, { kind: "merger", accounts: [7] })), null);
  // An old verdict, at an earlier head, asks again.
  assert.equal(
    why(
      entry(OTHER, asked, {
        pull: { myVerdict: { state: "approved", current: false } },
      }),
    ),
    "named",
  );
});

void test("newest first", () => {
  const at = (t: number) =>
    entry(OTHER, { kind: "reviewers", accounts: [ME] }, { updatedAt: t });
  assert.deepEqual(
    [at(1), at(3), at(2)].toSorted(newestFirst).map((e) => e.updatedAt),
    [3, 2, 1],
  );
});
