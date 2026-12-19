import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { issueId, issueOf, nodeId, parseNodeId } from "../src/ids.ts";

const repo = { id: 42, owner: "octo", name: "cat" };

void describe("an issue's id", () => {
  void it("says its repository and its number, at each end of what it holds", () => {
    const most = { repoId: 2 ** 31 - 1, number: 2 ** 22 - 1 };
    for (const at of [
      { repoId: 1, number: 1 },
      { repoId: 23, number: 206 },
      most,
    ])
      assert.deepEqual(issueOf(issueId(at.repoId, at.number)), at);
    assert.equal(issueId(most.repoId, most.number), Number.MAX_SAFE_INTEGER);
    assert.notEqual(issueId(1, 7), issueId(2, 7));
  });

  void it("is never a bare number, nor anything pairId doesn't make", () => {
    for (const id of [0, 1, 276, 2 ** 22 - 1, 2 ** 22, 1.5, -1, NaN, 2 ** 53])
      assert.equal(issueOf(id), undefined, String(id));
  });

  void it("throws past what it holds, rather than answer a rounded id", () => {
    for (const [repoId, number] of [
      [2 ** 31, 1],
      [0, 1],
      [1, 0],
      [1, 2 ** 22],
      [1.5, 1],
    ] as const)
      assert.throws(() => issueId(repoId, number), RangeError);
  });
});

void describe("node ids", () => {
  void it("round-trips a repository and an object within it", () => {
    assert.deepEqual(parseNodeId(nodeId("Repository", repo)), {
      type: "Repository",
      repoId: 42,
      owner: "octo",
      name: "cat",
      key: "",
    });
    assert.deepEqual(parseNodeId(nodeId("PullRequest", repo, 7)), {
      type: "PullRequest",
      repoId: 42,
      owner: "octo",
      name: "cat",
      key: "7",
    });
  });

  void it("uses GitHub's type prefixes", () => {
    assert.match(nodeId("PullRequestReviewComment", repo, 1), /^PRRC_/);
    assert.match(nodeId("Issue", repo, 1), /^I_/);
  });

  void it("refuses what isn't one of ours", () => {
    for (const id of [
      "",
      "R_",
      "XX_NDI6b2N0by9jYXQ",
      "constructor_NDI6b2N0by9jYXQ",
      "R_" + btoa("not-a-payload"),
      "R_%%%",
    ])
      assert.equal(parseNodeId(id), undefined, id);
  });
});
