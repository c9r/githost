// A part's presigned PUT signs its exact length with the host, so R2 refuses a PUT of any other.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { presignPart } from "../src/presign.ts";

const R2 = {
  endpoint: new URL("https://account.r2.cloudflarestorage.com"),
  bucket: "packs",
  accessKeyId: "AKID",
  secretAccessKey: "secret",
};
const AT = new Date(Date.UTC(2026, 11, 15, 12));

void describe("presignPart", () => {
  void it("signs the part's length with the host", async () => {
    const url = new URL(
      await presignPart(R2, "tmp/imports/r1/x", "up", 1, 4, AT, 3600),
    );
    assert.equal(
      url.searchParams.get("X-Amz-SignedHeaders"),
      "content-length;host",
    );
    assert.equal(url.searchParams.get("partNumber"), "1");
  });

  void it("signs another length to another signature", async () => {
    const sig = async (bytes: number) =>
      new URL(
        await presignPart(R2, "tmp/imports/r1/x", "up", 1, bytes, AT, 3600),
      ).searchParams.get("X-Amz-Signature");
    assert.notEqual(await sig(4), await sig(5));
  });
});
