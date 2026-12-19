import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { opensPage } from "../src/lib/opens-page.ts";

const asks = (headers: Record<string, string>, method = "GET"): boolean =>
  opensPage(new Request("http://githost.test/", { method, headers }));

void describe("opensPage", () => {
  void it("is a document someone went to", () => {
    assert.equal(asks({ "sec-fetch-dest": "document" }), true);
    // An older browser, which says only what it accepts.
    assert.equal(asks({ accept: "text/html,application/xhtml+xml" }), true);
  });

  void it("isn't a page fetched ahead, a post, an island, an image or a script's read", () => {
    const html = { accept: "text/html" };
    assert.equal(
      asks({
        "sec-fetch-dest": "document",
        "sec-purpose": "prefetch;prerender",
      }),
      false,
    );
    assert.equal(asks({ ...html, purpose: "prefetch" }), false);
    assert.equal(asks({ "sec-fetch-dest": "document" }, "POST"), false);
    assert.equal(asks({ ...html, "sec-fetch-dest": "empty" }), false);
    assert.equal(asks({ "sec-fetch-dest": "image" }), false);
    assert.equal(asks({ accept: "*/*" }), false);
    assert.equal(asks({}), false);
  });
});
