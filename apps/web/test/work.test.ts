// An agent's work as its page lists it (lib/account/work.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { GitEvent } from "../src/lib/api.ts";
import { workOf } from "../src/lib/account/work.ts";

const on17 = {
  cursor: "",
  repo: "harbor/host",
  agent: "harbor/lead",
  kind: "agent",
  number: 17,
  pull: true,
} as const;
const untitledApproval: GitEvent = {
  ...on17,
  id: 1,
  at: 1,
  type: "pull_request_review",
  action: "submitted",
  state: "APPROVED",
  title: "",
  body: null,
};
const merge: GitEvent = {
  ...on17,
  id: 2,
  at: 2,
  type: "pull_request",
  action: "closed",
  merged: true,
  title: "Count rows",
};

void test("a pull it approved and merged is one row, Merged", () => {
  assert.deepEqual(
    workOf([untitledApproval, merge]).map((r) => [r.kind, r.title]),
    [["Merged", "Count rows"]],
  );
});

void test("an approval that came without its pull's title takes it from another row", () => {
  assert.deepEqual(
    workOf([untitledApproval, { ...merge, action: "reopened" }]).map((r) => [
      r.kind,
      r.title,
      r.number,
    ]),
    [
      ["Reopened", "Count rows", 17],
      ["Approved", "Count rows", 17],
    ],
  );
});

void test("with no title anywhere, the number names it", () => {
  assert.equal(workOf([untitledApproval])[0]?.title, "#17");
});
