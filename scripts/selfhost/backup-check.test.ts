import { strict as assert } from "node:assert";
import { test } from "node:test";
import { backupOf } from "./backup-check.ts";

const sha = "87e5d07ec676aa11bb22cc33dd44ee55ff667788";
const entry = (over: object) => ({
  at: "2026-12-16T16:40:00Z",
  sha,
  dir: "backups/x",
  verified: true,
  repositories: 40,
  failed: 0,
  ...over,
});

void test("finds a verified backup on the live commit by its tag", () => {
  assert.equal(
    backupOf({ backups: [entry({})] }, "85623690c3cd")?.dir,
    "backups/x",
  );
});

void test("passes over one not verified, one with failures, and one on another commit", () => {
  const index = {
    backups: [
      entry({ verified: false }),
      entry({ failed: 2 }),
      entry({ sha: "55b945ef9b5e" + "0".repeat(28) }),
    ],
  };
  assert.equal(backupOf(index, "85623690c3cd"), undefined);
});

void test("takes an older entry when the newest isn't on the live commit", () => {
  const index = {
    backups: [
      entry({ sha: "af90bad37" + "0".repeat(31), dir: "new" }),
      entry({ dir: "older" }),
    ],
  };
  assert.equal(backupOf(index, "85623690c3cd")?.dir, "older");
});

void test("refuses a malformed index or tag", () => {
  assert.equal(backupOf(null, "85623690c3cd"), undefined);
  assert.equal(backupOf({ backups: "no" }, "85623690c3cd"), undefined);
  assert.equal(backupOf({ backups: [entry({})] }, ""), undefined);
  assert.equal(backupOf({ backups: [entry({})] }, "main"), undefined);
});
