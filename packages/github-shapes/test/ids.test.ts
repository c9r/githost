import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { nodeId, parseNodeId } from "../src/ids.ts";

const repo = { id: 42, owner: "octo", name: "cat" };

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
