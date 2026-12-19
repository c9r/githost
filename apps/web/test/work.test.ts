// An agent's work as its page lists it (lib/account/work.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { GitEvent } from "../src/lib/api.ts";
import { workOf } from "../src/lib/account/work.ts";

/** An event with what a row reads; the rest of its fields don't matter here. */
const event = (e: object): GitEvent =>
  ({
    repo: "harbor/host",
    number: 17,
    pull: true,
    ...e,
  }) as unknown as GitEvent;

void test("an approval that came without its pull's title takes it from the merge beside it", () => {
  const rows = workOf([
    event({
      type: "pull_request_review",
      action: "submitted",
      state: "APPROVED",
      title: "",
      at: 1,
    }),
    event({
      type: "pull_request",
      action: "closed",
      merged: true,
      title: "Count rows",
      at: 2,
    }),
  ]);
  assert.deepEqual(
    rows.map((r) => [r.kind, r.title, r.number]),
    [
      ["Merged", "Count rows", 17],
      ["Approved", "Count rows", 17],
    ],
  );
});

void test("with no title anywhere, the number names it", () => {
  const [row] = workOf([
    event({
      type: "pull_request_review",
      action: "submitted",
      state: "APPROVED",
      title: "",
      at: 1,
    }),
  ]);
  assert.equal(row?.title, "#17");
});
