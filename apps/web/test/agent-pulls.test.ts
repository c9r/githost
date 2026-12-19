// What an agent's merged pull request says it went in without (lib/account/agent-pulls.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mergedWithout,
  pullsShown,
  type AgentPull,
} from "../src/lib/account/agent-pulls.ts";

const MERGED: AgentPull = {
  repo: "ines/maps",
  number: 12,
  title: "Radius search",
  state: "merged",
  draft: false,
  createdAt: 1,
  updatedAt: 2,
  mergedAt: 2,
  additions: 4,
  deletions: 1,
  files: 1,
  checks: "passing",
  failing: [],
  review: "approved",
  conflicting: false,
  move: "nobody",
  moveBy: [],
  forViewer: false,
};

void test("a merge that was approved with its checks passing lacked nothing", () => {
  assert.deepEqual(mergedWithout(MERGED), []);
});

void test("a merge says each thing it went in without", () => {
  assert.deepEqual(
    mergedWithout({ ...MERGED, checks: undefined, review: "none" }),
    ["no checks on record", "no review"],
  );
  assert.deepEqual(mergedWithout({ ...MERGED, review: "commented" }), [
    "reviewed, not approved",
  ]);
  assert.deepEqual(mergedWithout({ ...MERGED, review: "changes_requested" }), [
    "changes were requested",
  ]);
});

void test("failing checks aren't missing ones: the row names them itself", () => {
  assert.deepEqual(mergedWithout({ ...MERGED, checks: "failing" }), []);
});

void test("an open pull lacks nothing yet", () => {
  assert.deepEqual(
    mergedWithout({
      ...MERGED,
      state: "open",
      checks: undefined,
      review: "none",
    }),
    [],
  );
});

void test("open ones and merged ones are each newest first, and one closed unmerged is in neither", () => {
  const p = (number: number, more: Partial<AgentPull>): AgentPull => ({
    ...MERGED,
    number,
    ...more,
  });
  const shown = pullsShown([
    p(1, { mergedAt: 10 }),
    p(2, { state: "open", mergedAt: undefined, updatedAt: 5 }),
    p(3, { mergedAt: 30 }),
    p(4, { state: "closed", mergedAt: undefined }),
    p(5, {
      state: "open",
      mergedAt: undefined,
      updatedAt: 9,
      checks: "failing",
    }),
  ]);
  assert.deepEqual(
    shown.open.map((x) => x.number),
    [5, 2],
  );
  assert.deepEqual(
    shown.merged.map((x) => x.number),
    [3, 1],
  );
});
