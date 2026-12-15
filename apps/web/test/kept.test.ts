// lib/restore.ts's kept names (lib/repo/kept.ts makes them): a kept tip's name carries its ref, when it was replaced, and repo's seq, and
// lib/restore.ts reads the first two from it as it always has.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  keptName,
  keptTip,
  RESTORE_WINDOW_DAYS,
  seqOf,
} from "../src/lib/restore.ts";

const at = Date.UTC(2026, 11, 15, 4, 5, 6);
const kept = {
  seq: 41,
  ref: "refs/heads/feature/x",
  oid: "a".repeat(40),
  peeled: null,
  at: at + 789,
  expiresAt: at + RESTORE_WINDOW_DAYS * 86_400_000,
  reason: "deletion" as const,
  by: null,
  kind: "user" as const,
};

void test("a kept name says which ref, when, and which seq", () => {
  const name = keptName(kept);
  assert.equal(name, "refs/archive/heads/feature/x/20261215T040506Z-41");
  assert.deepEqual(keptTip(name), {
    ref: "refs/heads/feature/x",
    at,
    until: at + RESTORE_WINDOW_DAYS * 86_400_000,
  });
  assert.equal(seqOf(name), 41);
});

void test("a name without a seq, or not a kept tip's, has none", () => {
  assert.equal(seqOf("refs/archive/heads/x/20261215T040506Z"), null);
  assert.equal(seqOf("refs/heads/x"), null);
  assert.equal(seqOf("refs/archive/heads/x/20261215T040506Z-1-2"), null);
});
