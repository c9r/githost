// lib/feedrows.ts: consecutive updates to one ref become one run only when they moved it the same
// way (the same reason, and forced or not).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { GitEvent } from "../src/lib/api.ts";
import { feedRows } from "../src/lib/feedrows.ts";

const push = (
  id: number,
  over: { reason?: "push" | "restore"; forced?: boolean } = {},
): GitEvent => ({
  id,
  cursor: "",
  at: 1000 - id,
  repo: "ada/atlas",
  agent: "builder-1",
  kind: "agent",
  type: "ref.updated",
  ref: "refs/heads/main",
  old: "a".repeat(40),
  new: "b".repeat(40),
  reason: over.reason ?? "push",
  ...(over.forced === undefined ? {} : { forced: over.forced }),
});

void test("a force push and a restore stand apart from the plain pushes around them", () => {
  const rows = feedRows([
    push(1, { forced: false }),
    push(2, { forced: false }),
    push(3, { forced: true }),
    push(4, { reason: "restore", forced: true }),
    push(5, { forced: false }),
  ]);
  assert.deepEqual(
    rows.map((r) => ("run" in r ? r.run.map((e) => e.id) : [r.one.id])),
    [[1, 2], [3], [4], [5]],
  );
});
