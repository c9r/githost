// "Since you were last caught up" (lib/standing/since.ts): only what githost recorded after the
// viewer's marker, counted by who did it.
import { test } from "node:test";
import assert from "node:assert/strict";
import type * as Repo from "@githost/repo/repo";
import {
  anything,
  branchRef,
  LANDED_READ,
  sinceOf,
} from "../src/lib/standing/since.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

const update = (
  seq: number,
  at: number,
  by: number | null,
): Repo.RefUpdate => ({
  seq,
  ref: "refs/heads/main",
  old: null,
  new: null,
  by: by === null ? null : { accountId: by, ownerId: null },
  kind: "agent",
  reason: "push",
  session: null,
  chain: [],
  at,
  kept: false,
  replaced: false,
});

void test("what landed since, by whom, most first; cards closed and sessions ended since", () => {
  const s = sinceOf({
    at: NOW - 3 * HOUR,
    log: [
      update(9, NOW - HOUR, 21),
      update(8, NOW - HOUR - 1, 22),
      update(7, NOW - 2 * HOUR, 21),
      // Before the marker: already seen.
      update(6, NOW - 4 * HOUR, 23),
    ],
    closed: [
      { path: "issues/a.md", title: "A", changedAt: NOW - HOUR },
      { path: "issues/b.md", title: "B", changedAt: NOW - 5 * HOUR },
      { path: "issues/c.md", title: "C", changedAt: null },
    ],
    runs: [
      {
        agentId: 21,
        run: {
          kind: "over",
          words: "stopped",
          cause: "stopped",
          next: "none",
          at: NOW - HOUR,
          detail: undefined,
        },
      },
      {
        agentId: 22,
        run: {
          kind: "over",
          words: "stopped",
          cause: "stopped",
          next: "none",
          at: NOW - 4 * HOUR,
          detail: undefined,
        },
      },
      { agentId: 23, run: { kind: "at-work" } },
    ],
  });
  assert.deepEqual(s.landed, [
    { by: 21, count: 2 },
    { by: 22, count: 1 },
  ]);
  assert.equal(s.landedTotal, 3);
  assert.equal(s.landedMore, false);
  assert.deepEqual(s.closed, [{ path: "issues/a.md", title: "A" }]);
  assert.deepEqual(
    s.ended.map((e) => e.agentId),
    [21],
  );
  assert.equal(anything(s), true);
});

void test("a full page of landings since is a lower bound; nothing since says so", () => {
  const full = Array.from({ length: LANDED_READ }, (_, i) =>
    update(i, NOW - i, 21),
  );
  assert.equal(
    sinceOf({ at: NOW - HOUR, log: full, closed: [], runs: [] }).landedMore,
    true,
  );
  const none = sinceOf({ at: NOW, log: full, closed: [], runs: [] });
  assert.equal(none.landedTotal, 0);
  assert.equal(anything(none), false);
});

void test("a branch named either way is the same ref", () => {
  assert.deepEqual(branchRef("refs/heads/main"), {
    ref: "refs/heads/main",
    name: "main",
  });
  assert.deepEqual(branchRef("main"), { ref: "refs/heads/main", name: "main" });
});
