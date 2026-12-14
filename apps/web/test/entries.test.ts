// A conversation's timeline (lib/entries.ts): what each loader leaves out, and time order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { issueEntries, pullEntries } from "../src/lib/entries.ts";
// Plain fixtures with the fields the loaders read: the app's types come with its Workers-typed API.
const at = (m: number) => new Date(Date.UTC(2026, 11, 14, 9, m)).toISOString();
const ev = (
  id: number,
  event: string,
  m: number,
  commit_id: string | null = null,
) => ({ id, event, created_at: at(m), commit_id });
const comment = (id: number, m: number) => ({ id, created_at: at(m) });
const review = (id: number, m: number, state: string, body: string | null) => ({
  id,
  state,
  body,
  submitted_at: at(m),
});

void test("an issue's entries leave out its opening and come in time order", () => {
  const got = issueEntries(
    [comment(1, 3)],
    [ev(10, "opened", 0), ev(11, "labeled", 5), ev(12, "closed", 1)],
  );
  assert.deepEqual(
    got.map((x) =>
      x.k === "comment" ? `c${x.c.id}` : x.k === "event" ? x.e.event : x.k,
    ),
    ["closed", "c1", "labeled"],
  );
});

void test("a merged pull request says its merge once, and an empty commenting review says nothing", () => {
  const got = pullEntries({
    comments: [comment(1, 2)],
    events: [
      ev(10, "opened", 0),
      ev(11, "merged", 9, "abc"),
      ev(12, "closed", 9, "abc"),
      ev(13, "referenced", 9, "abc"),
      ev(14, "referenced", 4, "def"),
      ev(15, "submitted", 3),
    ],
    reviews: [
      review(20, 3, "COMMENTED", null),
      review(21, 5, "COMMENTED", null),
      review(22, 6, "APPROVED", null),
    ],
    loose: [],
    withThreads: new Set([21]),
    merged: true,
  });
  assert.deepEqual(
    got.map((x) =>
      x.k === "comment"
        ? `c${x.c.id}`
        : x.k === "event"
          ? `${x.e.event}:${x.e.commit_id}`
          : x.k === "review"
            ? `r${x.r.id}`
            : x.k,
    ),
    ["c1", "referenced:def", "r21", "r22"],
  );
});

void test("before its merge, a pull request's closing is an entry", () => {
  const got = pullEntries({
    comments: [],
    events: [ev(12, "closed", 9)],
    reviews: [],
    loose: [],
    withThreads: new Set(),
    merged: false,
  });
  assert.equal(got.length, 1);
});
