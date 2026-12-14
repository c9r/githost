// A conversation's timeline (lib/entries.ts): what each loader leaves out, and time order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { issueEntries, pullEntries } from "../src/lib/entries.ts";
import type {
  IssueComment,
  IssueEvent,
  PullReview,
  Reactions,
  User,
} from "../src/lib/collab.ts";

const at = (m: number) => new Date(Date.UTC(2026, 11, 14, 9, m)).toISOString();
const user: User = { login: "ada", type: "User" };
const reactions: Reactions = {
  total_count: 0,
  "+1": 0,
  "-1": 0,
  laugh: 0,
  hooray: 0,
  confused: 0,
  heart: 0,
  rocket: 0,
  eyes: 0,
};
const ev = (
  id: number,
  event: string,
  m: number,
  commit_id: string | null = null,
): IssueEvent => ({ id, event, created_at: at(m), commit_id, actor: null });
const comment = (id: number, m: number): IssueComment => ({
  id,
  body: "hi",
  user,
  created_at: at(m),
  updated_at: at(m),
  reactions,
});
const review = (
  id: number,
  m: number,
  state: PullReview["state"],
  body: string | null,
): PullReview => ({
  id,
  user,
  body,
  state,
  commit_id: null,
  submitted_at: at(m),
  revision: 1,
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
