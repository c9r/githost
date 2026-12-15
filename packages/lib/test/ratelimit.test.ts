// The rate limit's contract (src/ratelimit.ts): its one helper, the bucket a charge lands in.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Rate from "../src/ratelimit.ts";

void describe("bucketOf", () => {
  void it("is the account's bucket for a resource, or a token's own beside it", () => {
    assert.equal(Rate.bucketOf("core", null), "core");
    assert.equal(Rate.bucketOf("graphql", "tok-1"), "graphql:t:tok-1");
    assert.notEqual(Rate.bucketOf("web", "tok-1"), Rate.bucketOf("web", null));
  });
});
