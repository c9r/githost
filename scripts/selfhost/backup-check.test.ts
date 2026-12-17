import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  ageOf,
  countOf,
  localBackupProblems,
  recentBackup,
} from "./backup-check.ts";

const now = Date.parse("2026-12-16T18:00:00Z");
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

void test("finds a verified backup taken within the day, on any commit", () => {
  const found = recentBackup(
    { backups: [entry({ sha: "55b945ef9b5e" + "0".repeat(28) })] },
    now,
  );
  assert.equal(found?.dir, "backups/x");
  assert.equal(ageOf(found, now), "1h 20m");
});

void test("takes the newest that qualifies, whatever the order", () => {
  const index = {
    backups: [
      entry({ at: "2026-12-16T02:00:00Z", dir: "older" }),
      entry({ at: "2026-12-16T12:00:00Z", dir: "newer" }),
      entry({
        at: "2026-12-16T17:00:00Z",
        dir: "newest-unverified",
        verified: false,
      }),
    ],
  };
  assert.equal(recentBackup(index, now)?.dir, "newer");
});

void test("a backup in which some repositories failed still counts, and says so", () => {
  const found = recentBackup(
    {
      backups: [
        entry({ at: "2026-12-16T10:00:00Z", dir: "older-whole" }),
        entry({ dir: "newer-one-failed", repositories: 78, failed: 1 }),
      ],
    },
    now,
  );
  assert.equal(found?.dir, "newer-one-failed");
  assert.equal(countOf(found), "78 of 79 repositories, 1 failed");
  assert.equal(countOf(entry({})), "40 of 40 repositories");
});

void test("passes over one not verified, one that doesn't say what failed, a stale one and one from the future", () => {
  const index = {
    backups: [
      entry({ verified: false }),
      entry({ failed: undefined }),
      entry({ failed: -1 }),
      entry({ at: "2026-12-15T17:59:00Z" }),
      entry({ at: "2026-12-16T18:05:00Z" }),
      entry({ sha: "85623690c" }),
      entry({ at: "yesterday" }),
    ],
  };
  assert.equal(recentBackup(index, now), undefined);
});

void test("a backup on a 12-hex version tag counts", () => {
  assert.equal(
    recentBackup({ backups: [entry({ sha: "cc3b0b016b3c" })] }, now)?.dir,
    "backups/x",
  );
});

void test("a backup exactly a day old still counts", () => {
  assert.equal(
    recentBackup({ backups: [entry({ at: "2026-12-15T18:00:00Z" })] }, now)
      ?.dir,
    "backups/x",
  );
});

void test("refuses a malformed index", () => {
  assert.equal(recentBackup(null, now), undefined);
  assert.equal(recentBackup({ backups: "no" }, now), undefined);
  assert.equal(recentBackup({}, now), undefined);
});

const local = (over: object) => ({
  at: "2026-12-16T16:40:00Z",
  base: "https://git.example.com",
  version: "cc3b0b016b3c",
  accounts: 12,
  done: ["a/b"],
  failed: [],
  ...over,
});

void test("a local backup of this instance, from today, with its accounts, will do", () => {
  assert.deepEqual(localBackupProblems(local({}), "git.example.com", now), []);
  assert.deepEqual(
    localBackupProblems(
      local({ base: "https://api.git.example.com" }),
      "git.example.com",
      now,
    ),
    [],
  );
  assert.deepEqual(
    localBackupProblems(
      local({ failed: [{ repo: "a/c" }] }),
      "git.example.com",
      now,
    ),
    [],
  );
});

void test("a local backup that's stale, of another instance, without accounts or not saying what failed won't", () => {
  const problems = localBackupProblems(
    local({
      at: "2026-12-14T00:00:00Z",
      base: "https://other.example.com",
      accounts: null,
      failed: "some",
    }),
    "git.example.com",
    now,
  );
  assert.equal(problems.length, 4);
  assert.deepEqual(
    localBackupProblems(null, "git.example.com", now).length > 0,
    true,
  );
});
