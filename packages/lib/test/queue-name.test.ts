import assert from "node:assert/strict";
import { test } from "node:test";
import { queueNamed } from "../src/queue-name.ts";

const NAMES = [
  "githost-pack-jobs",
  "githost-hook-deliveries",
  "githost-notify",
  "githost-notify-deliver",
] as const;

void test("a queue is known by its own name, and by any instance's prefix", () => {
  for (const n of NAMES) {
    assert.equal(queueNamed(n, NAMES), n);
    assert.equal(queueNamed(`gh-${n.slice(8)}`, NAMES), n);
    assert.equal(queueNamed(`my-git-host-${n.slice(8)}`, NAMES), n);
  }
});

void test("a queue that's none of them is undefined", () => {
  for (const q of ["gh-dead", "ghpack-jobs", "pack-jobs", "gh-jobs", ""])
    assert.equal(queueNamed(q, NAMES), undefined);
});
