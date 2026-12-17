// What agents spent on a repository's issues (program #389): a row counts only when its own owner,
// asked once, named its agent as one the viewer may read (rev-auth, githost#51/#53). Another
// owner's yes, a row with no owner, or an owner past the two asked never reaches a total.
import { test } from "node:test";
import assert from "node:assert/strict";
import type * as Spend from "@githost/repo/spend";
import {
  askOf,
  dollars,
  MAX_OWNERS,
  shownOf,
} from "../src/lib/standing/spent.ts";

const row = (
  issue: Spend.Issue,
  agentId: number,
  ownerId: number,
  microUsd: number,
): Spend.Row => ({
  issue,
  title: null,
  agentId,
  budgetId: agentId,
  ownerId,
  microUsd,
  at: 1,
});

const ORG = 10;
const OTHER = 20;
const THIRD = 30;
const rows = [
  row({ number: 1 }, 101, ORG, 5_000_000),
  row({ number: 1 }, 201, OTHER, 3_000_000),
  row({ path: "issues/x.md" }, 102, ORG, 1_000_000),
  row({ number: 2 }, 301, THIRD, 500_000),
  row({ number: 2 }, 401, 0, 400_000),
];

void test("asks each owner once, the two with most spent here, about its own agents only", () => {
  const asked = askOf(rows);
  assert.equal(asked.size, MAX_OWNERS);
  assert.deepEqual(
    [...asked.entries()],
    [
      [ORG, [101, 102]],
      [OTHER, [201]],
    ],
  );
});

void test("counts a row only when its own owner named its agent", () => {
  // OTHER names ORG's agent 101 (and THIRD isn't asked): neither counts.
  const shown = shownOf(
    rows,
    false,
    new Map([
      [ORG, new Set([102])],
      [OTHER, new Set([101, 201])],
    ]),
  );
  assert.equal(shown.total, 1_000_000 + 3_000_000);
  assert.deepEqual(
    shown.issues.map((i) => [
      i.issue,
      i.microUsd,
      i.shares.map((s) => s.agentId),
    ]),
    [
      [{ number: 1 }, 3_000_000, [201]],
      [{ path: "issues/x.md" }, 1_000_000, [102]],
    ],
  );
  assert.equal(shown.withheld, true);
});

void test("an agent's spending on an issue is one share, whichever budgets it came out of", () => {
  const one = row({ number: 1 }, 101, ORG, 5_000_000);
  const shown = shownOf(
    [one, { ...one, budgetId: 102, microUsd: 2_000_000, at: 9 }],
    false,
    new Map([[ORG, new Set([101])]]),
  );
  assert.deepEqual(shown.issues[0]?.shares, [
    { agentId: 101, microUsd: 7_000_000, lastAt: 9 },
  ]);
});

void test("says nothing was left out only when every row counted and none were past the limit", () => {
  const two = rows.slice(0, 2);
  const all = new Map([
    [ORG, new Set([101])],
    [OTHER, new Set([201])],
  ]);
  assert.equal(shownOf(two, false, all).withheld, false);
  assert.equal(shownOf(two, true, all).withheld, true);
});

void test("dollars round down, so a total never claims more than was spent", () => {
  assert.equal(dollars(12_409_999), "$12.40");
  assert.equal(dollars(1_234_567_890), "$1,234.56");
  assert.equal(dollars(0), "$0.00");
});
