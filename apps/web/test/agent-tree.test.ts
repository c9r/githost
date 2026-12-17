// /agents' team (lib/account/agent-tree.ts): a filter keeps the path down to what it keeps, a revoked
// agent's reports move up to its place, and a count below says what a fold holds.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  countBelow,
  flatten,
  prune,
  withoutRevoked,
} from "../src/lib/account/agent-tree.ts";
import type { TreeNode } from "../src/lib/account/tree.ts";

const node = (
  login: string,
  below: readonly TreeNode[] = [],
  revoked = false,
): TreeNode => ({
  login,
  depth: 0,
  started: below.length,
  session: { state: "none", since: null, session: null },
  revoked,
  creatorLeft: false,
  on: null,
  below,
});

const names = (nodes: readonly TreeNode[]): string[] =>
  flatten(nodes).map((n) => n.login);

const tree = [
  node("lead", [
    node("product-head", [node("back-page"), node("feeds")]),
    node("platform-lead", [node("plat-d1")]),
  ]),
  node("walker"),
];

void test("team: a filter keeps the path to each match, so the tree still reads as one", () => {
  const ready = new Set(["feeds"]);
  assert.deepEqual(names(prune(tree, (n) => ready.has(n.login))), [
    "lead",
    "product-head",
    "feeds",
  ]);
  assert.deepEqual(
    prune(tree, () => false),
    [],
  );
});

void test("team: a fold counts what's below it, and what's ready there", () => {
  assert.equal(
    countBelow(tree[0]!, () => true),
    5,
  );
  assert.equal(
    countBelow(tree[0]!, (n) => n.login === "plat-d1" || n.login === "lead"),
    1,
  );
});

void test("team: a revoked agent leaves the tree, and those it started take its place", () => {
  const gone = [node("lead", [node("trial-2a", [node("kit-2a")], true)])];
  assert.deepEqual(names(withoutRevoked(gone)), ["lead", "kit-2a"]);
});
