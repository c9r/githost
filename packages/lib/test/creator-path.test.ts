// An agent's creator path (src/creator-path.ts): string order is chain order, and a subtree is one
// range that holds everything below its root and nothing else, whatever the ids.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_PATH_DEPTH,
  creatorPath,
  depthOf,
  idsOf,
  subtreeRange,
} from "../src/creator-path.ts";

/** Agents here are the ids at or above 1,000; below are people. */
const isAgent = (id: number): boolean => id >= 1_000;
const OWNER = 7;

void describe("creatorPath", () => {
  void it("runs owner first, then the agents root first, then itself, skipping people", () => {
    // Made by 1002, made by 1001, made by a member (8) of the owner's org.
    const path = creatorPath(OWNER, [1002, 1001, 8], 1003, isAgent);
    assert.deepEqual(idsOf(path), [OWNER, 1001, 1002, 1003]);
    assert.equal(depthOf(path), 2);
    assert.equal(depthOf(creatorPath(OWNER, [OWNER], 1001, isAgent)), 0);
  });

  void it("sorts as the tree reads, depth first, siblings by id", () => {
    const root = creatorPath(OWNER, [OWNER], 1001, isAgent);
    const child = creatorPath(OWNER, [1001, OWNER], 1005, isAgent);
    const grandchild = creatorPath(OWNER, [1005, 1001, OWNER], 1002, isAgent);
    const sibling = creatorPath(OWNER, [1001, OWNER], 1010, isAgent);
    const nextRoot = creatorPath(OWNER, [OWNER], 1003, isAgent);
    const sorted = [nextRoot, sibling, grandchild, child, root].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    assert.deepEqual(sorted, [root, child, grandchild, sibling, nextRoot]);
  });

  void it("keeps a subtree's range to what's below its root, even when one id's digits begin another's", () => {
    // 0x1 and 0x10 (1 and 16 written as hex): unpadded, "…1" would begin "…10".
    const a = creatorPath(OWNER, [OWNER], 0x1001, isAgent);
    const b = creatorPath(OWNER, [OWNER], 0x10010, isAgent);
    const belowA = creatorPath(OWNER, [0x1001, OWNER], 0x2000, isAgent);
    const range = subtreeRange(a);
    const inside = (p: string): boolean => p > range.from && p < range.to;
    assert.equal(inside(belowA), true);
    assert.equal(inside(b), false);
    assert.equal(inside(a), false);
    // The largest id fits a segment, and sorts below the range's end.
    const big = creatorPath(
      OWNER,
      [0x1001, OWNER],
      Number.MAX_SAFE_INTEGER,
      isAgent,
    );
    assert.equal(inside(big), true);
  });

  void it("is capped by the chain an agent can be made at", () => {
    const chain = Array.from(
      { length: MAX_PATH_DEPTH },
      (_, i) => 1_000 + MAX_PATH_DEPTH - i,
    );
    const path = creatorPath(OWNER, chain, 2_000, isAgent);
    assert.equal(depthOf(path), MAX_PATH_DEPTH);
  });
});
