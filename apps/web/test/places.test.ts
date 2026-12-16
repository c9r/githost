// Where an answer to a guess with no issue can be kept.
import { test } from "node:test";
import assert from "node:assert/strict";
import { placesOf } from "../src/lib/standing/places.ts";

type Entry = Parameters<typeof placesOf>[0][number];

const repo = (over: Partial<Entry>): Entry => ({
  repoId: 1,
  name: "orbit",
  ownerId: 1,
  ownerLogin: "geo",
  visibility: "private",
  createdAt: 0,
  description: null,
  defaultBranch: null,
  parentId: null,
  updatedAt: 0,
  pushedAt: null,
  lastPush: null,
  refs: 0,
  openPulls: 0,
  role: "write",
  ...over,
});

test("offers the repositories the viewer can write to, the latest to change first, and says which anyone can read", () => {
  assert.deepEqual(
    placesOf([
      repo({ name: "read-only", role: "read", updatedAt: 9 }),
      repo({ name: "signed-out", role: null, updatedAt: 8 }),
      repo({ name: "older", role: "admin", updatedAt: 1 }),
      repo({ name: "newer", updatedAt: 2, visibility: "public" }),
    ]),
    [
      { name: "geo/newer", open: true },
      { name: "geo/older", open: false },
    ],
  );
});
