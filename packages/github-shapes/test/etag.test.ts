import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { conditionalTag, ifNoneMatchHas, weakTag } from "../src/etag.ts";

void describe("etags", () => {
  void it("makes a stable weak tag of 22 characters", async () => {
    const a = await weakTag("hello");
    assert.match(a, /^W\/"[A-Za-z0-9_-]{22}"$/);
    assert.equal(await weakTag(new TextEncoder().encode("hello")), a);
    assert.notEqual(await weakTag("hello!"), a);
  });

  void it("matches If-None-Match weakly, with * and lists", () => {
    const tag = 'W/"abc"';
    assert.equal(ifNoneMatchHas(null, tag), false);
    assert.equal(ifNoneMatchHas("", tag), false);
    assert.equal(ifNoneMatchHas("*", tag), true);
    assert.equal(ifNoneMatchHas('"abc"', tag), true);
    assert.equal(ifNoneMatchHas('W/"x", W/"abc"', tag), true);
    assert.equal(ifNoneMatchHas('W/"x"', tag), false);
  });

  void it("keys a conditional tag by caller, path and version", async () => {
    const t = await conditionalTag("octo", "/repos/o/r?page=2", 5);
    assert.notEqual(await conditionalTag("cat", "/repos/o/r?page=2", 5), t);
    assert.notEqual(await conditionalTag("octo", "/repos/o/r?page=3", 5), t);
    assert.notEqual(await conditionalTag("octo", "/repos/o/r?page=2", 6), t);
    assert.equal(await conditionalTag("octo", "/repos/o/r?page=2", "5"), t);
  });
});
