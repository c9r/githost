// A conversation's timeline (lib/entries.ts): what each loader leaves out, and time order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileEntries, issueEntries, pullEntries } from "../src/lib/entries.ts";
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

void test("a merge's closed event, which names no commit, has no row; an earlier close keeps its own", () => {
  const got = pullEntries({
    comments: [],
    events: [
      ev(10, "closed", 2),
      ev(11, "reopened", 3),
      ev(12, "closed", 9),
      ev(13, "merged", 9, "abc"),
    ],
    reviews: [],
    loose: [],
    withThreads: new Set<number>(),
    merged: true,
  });
  assert.deepEqual(
    got.map((x) => (x.k === "event" ? `${x.e.event}:${String(x.e.id)}` : x.k)),
    ["closed:10", "reopened:11"],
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

void test("an issue file's board moves by one person run together into one row; a comment or another person breaks the run", () => {
  const at = (min: number) =>
    new Date(Date.UTC(2026, 11, 14, 10, min)).toISOString();
  const ev = (
    event: string,
    who: string,
    min: number,
    from?: string,
    to?: string,
  ) => ({
    event,
    commit_id: null,
    created_at: at(min),
    actor: { login: who },
    from,
    to,
  });
  const out = fileEntries(
    [{ at: at(20), id: "c1" }],
    [
      ev("moved", "ines", 0, "next", "doing"),
      ev("reordered", "ines", 2, "3", "1"),
      ev("moved", "ines", 4, "doing", "review"),
      ev("moved", "rhea", 5, "review", "doing"),
      ev("moved", "ines", 30, "doing", "done"),
      ev("assigned", "ines", 31),
    ],
  );
  assert.deepEqual(
    out.map((x) =>
      x.k === "event"
        ? [x.e.event, x.e.actor.login, x.e.run ?? null]
        : ["comment"],
    ),
    [
      [
        "moved",
        "ines",
        { from: "next", to: "review", moves: 2, reordered: true },
      ],
      ["moved", "rhea", null],
      ["comment"],
      ["moved", "ines", null],
      ["assigned", "ines", null],
    ],
  );
  // Far apart, the same person's moves stay rows of their own.
  const apart = fileEntries(
    [],
    [
      ev("moved", "ines", 0, "next", "doing"),
      ev("moved", "ines", 15, "doing", "review"),
    ],
  );
  assert.equal(apart.length, 2);
  // A reorder alone stays a reorder.
  const r = fileEntries(
    [],
    [
      ev("reordered", "ines", 0, "3", "1"),
      ev("reordered", "ines", 1, "1", "0"),
    ],
  );
  assert.deepEqual(
    r.map((x) => (x.k === "event" ? x.e.run : null)),
    [{ from: null, to: null, moves: 0, reordered: true }],
  );
});

void test("pushes in a row by one person are one line; a comment, another pusher or a force push ends the run", () => {
  const push = (
    id: number,
    m: number,
    who: string,
    before: string,
    after: string,
    event = "head_ref_pushed",
  ) => ({ ...ev(id, event, m, after), actor: { login: who }, before });
  const got = pullEntries({
    comments: [comment(1, 5)],
    events: [
      push(10, 1, "ada", "a0", "a1"),
      push(11, 2, "ada", "a1", "a2"),
      push(12, 3, "ada", "a2", "a3"),
      push(13, 6, "ada", "a3", "a4"),
      push(14, 7, "bo", "a4", "a5"),
      push(15, 8, "bo", "a5", "b6", "head_ref_force_pushed"),
      push(16, 9, "bo", "b6", "b7"),
    ],
    reviews: [],
    loose: [],
    withThreads: new Set<number>(),
    merged: false,
  });
  assert.deepEqual(
    got.map((x) =>
      x.k === "event"
        ? `${String(x.e.id)}${x.pushes !== undefined ? ` ×${String(x.pushes.n)} from ${String(x.pushes.from)}` : ""}`
        : x.k,
    ),
    ["12 ×3 from a0", "comment", "13", "14", "15", "16"],
  );
});
