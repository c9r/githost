// A reader's egress (src/reader-egress.ts, which egress.ts applies to a reader's Container;
// design/engine-reads.md §8): reads of packs and their indexes only, whatever its token says.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readerMay } from "../src/reader-egress.ts";

const PACK = "r5/1700000000000-0000-test.pack";

void describe("a reader's egress", () => {
  void it("reads packs and their indexes, any repository's (its token and grants decide which)", () => {
    assert.ok(readerMay("GET", `/internal/packs/${PACK}`));
    assert.ok(
      readerMay("GET", `/internal/packs/r5/1700000000000-0000-test.idx`),
    );
    assert.ok(
      readerMay("GET", `/internal/packs/r2/1700000000000-0000-test.pack`),
    );
  });

  void it("puts and deletes its flights' parts, and reads none of them through the egress", () => {
    const part = `/internal/flights/r5/${"a".repeat(64)}/0`;
    assert.ok(readerMay("PUT", part));
    assert.ok(readerMay("DELETE", part));
    assert.ok(!readerMay("GET", part));
    // A part past one request's body: a multipart upload, started and completed by POST.
    assert.ok(readerMay("POST", `${part}/uploads`));
    assert.ok(readerMay("PUT", `${part}/uploads/u/1`));
    assert.ok(readerMay("POST", `${part}/uploads/u/complete`));
  });

  void it("refuses every write, an upload, and imports, search and CI objects", () => {
    for (const [method, path] of [
      ["PUT", `/internal/packs/${PACK}`],
      ["POST", `/internal/packs/${PACK}/uploads`],
      ["PUT", `/internal/packs/${PACK}/uploads/abc/1`],
      ["GET", `/internal/packs/${PACK}/uploads/abc`],
      ["DELETE", `/internal/packs/${PACK}`],
      ["GET", `/internal/imports/r5/11111111-1111-1111-1111-111111111111`],
      ["GET", `/internal/search/r5/seg-1.seg`],
      ["GET", `/internal/ci/r5/log`],
    ] as const)
      assert.ok(!readerMay(method, path), `${method} ${path}`);
  });
});
