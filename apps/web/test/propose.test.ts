// Which branches "Compare & pull request" offers, and what the compare page's form starts with.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  branchTitle,
  proposalDefaults,
  recentPushes,
  RECENT_MS,
} from "../src/lib/propose.ts";

const now = 1_800_000_000_000;
const A = "a".repeat(40),
  B = "b".repeat(40),
  C = "c".repeat(40),
  Z = "0".repeat(40);
const push = (
  ref: string,
  agent: string,
  nw: string,
  ago: number,
  on_behalf_of: { login: string } | null = null,
  kind = "agent",
) => ({
  agent,
  kind,
  ref: `refs/heads/${ref}`,
  old: Z,
  new: nw,
  at: now - ago,
  on_behalf_of,
});
const refs = (m: Record<string, string>) =>
  Object.entries(m).map(([n, oid]) => ({ name: `refs/heads/${n}`, oid }));

void test("the viewer's own push and their agent's push on their behalf are offered, newest first", () => {
  const log = [
    push("mine", "rhea", A, 60_000, null, "user"),
    push("scouted", "rhea-scout", B, 120_000, { login: "rhea" }),
    push("theirs", "other", C, 1000),
  ];
  const r = recentPushes(
    "rhea",
    log,
    refs({ mine: A, scouted: B, theirs: C }),
    [],
    "main",
    now,
  );
  assert.deepEqual(
    r.shown.map((p) => [p.branch, p.agent, p.forViewer]),
    [
      ["mine", "rhea", false],
      ["scouted", "rhea-scout", true],
    ],
  );
  assert.equal(r.more, 0);
});

void test("not offered: older than a day, the default branch, deleted, moved since, already proposed, or someone else's later push", () => {
  const log = [
    push("taken", "other", B, 1000), // someone else pushed last
    push("taken", "rhea", A, 2000),
    push("old", "rhea", A, RECENT_MS + 1),
    push("main", "rhea", A, 1000),
    push("gone", "rhea", Z, 1000),
    push("moved", "rhea", A, 1000),
    push("open", "rhea", A, 1000),
  ];
  const r = recentPushes(
    "rhea",
    log,
    refs({ taken: B, old: A, main: A, moved: C, open: A }),
    ["open"],
    "main",
    now,
  );
  assert.deepEqual(r.shown, []);
});

void test("not offered: a branch whose tip is already a pull request's head, merged or open", () => {
  const log = [push("a1", "qa1", A, 1000), push("fresh", "qa1", B, 2000)];
  const r = recentPushes(
    "qa1",
    log,
    [
      { name: "refs/heads/a1", oid: A, pull: 1 },
      { name: "refs/heads/fresh", oid: B },
    ],
    [],
    "main",
    now,
  );
  assert.deepEqual(
    r.shown.map((p) => p.branch),
    ["fresh"],
  );
});

void test("not offered: a branch at a commit the default branch is at, or was", () => {
  const log = [
    push("same", "rhea", B, 1000),
    push("behind", "rhea", A, 1500),
    push("ahead", "rhea", C, 2000),
    { ...push("main", "rhea", B, 3000), old: A },
  ];
  const r = recentPushes(
    "rhea",
    log,
    refs({ same: B, behind: A, ahead: C, main: B }),
    [],
    "main",
    now,
  );
  assert.deepEqual(
    r.shown.map((p) => p.branch),
    ["ahead"],
  );
});

void test("three shown, the rest counted; nobody signed in sees none", () => {
  const log = ["a", "b", "c", "d", "e"].map((b, i) =>
    push(b, "rhea", A, 1000 * (i + 1)),
  );
  const r = recentPushes(
    "rhea",
    log,
    refs({ a: A, b: A, c: A, d: A, e: A }),
    [],
    "main",
    now,
  );
  assert.deepEqual(
    r.shown.map((p) => p.branch),
    ["a", "b", "c"],
  );
  assert.equal(r.more, 2);
  assert.deepEqual(recentPushes(null, log, [], [], "main", now), {
    shown: [],
    more: 0,
  });
});

void test("titles: one commit's subject and body, else the branch's last segment as words", () => {
  assert.equal(
    branchTitle("agents/migration/billing-regions"),
    "Billing regions",
  );
  assert.equal(branchTitle("refs/heads/fix_cache-ttl"), "Fix cache ttl");
  assert.deepEqual(
    proposalDefaults("x/y", [
      {
        message:
          "Cache lookups for an hour\n\nThey were refetched on every call.",
      },
    ]),
    {
      title: "Cache lookups for an hour",
      body: "They were refetched on every call.",
    },
  );
  assert.deepEqual(
    proposalDefaults("x/add-tests", [{ message: "a" }, { message: "b" }]),
    { title: "Add tests", body: "" },
  );
});
