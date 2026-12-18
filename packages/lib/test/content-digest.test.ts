import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { contentDigest, sha256OfDigest } from "../src/content-digest.ts";

const hex = (s: string): string => createHash("sha256").update(s).digest("hex");

void describe("Content-Digest (RFC 9530)", () => {
  void it("writes and reads RFC 9530's own example", () => {
    // RFC 9530, section 2: the digest of the body {"hello": "world"}.
    const rfc = "sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:";
    assert.equal(contentDigest(hex('{"hello": "world"}')), rfc);
    assert.equal(sha256OfDigest(rfc), hex('{"hello": "world"}'));
  });

  void it("finds sha-256 among other algorithms", () => {
    const v = `sha-512=:YQ==:, sha-256=:${contentDigest(hex("x")).slice(9)}`;
    assert.equal(sha256OfDigest(v), hex("x"));
  });

  void it("reads nothing from a missing, other or malformed value", () => {
    for (const v of [
      null,
      undefined,
      "",
      "sha-512=:YQ==:",
      "sha-256=:YQ==:",
      "sha-256=:not base64!:",
      "sha-256=" + hex("x"),
    ])
      assert.equal(sha256OfDigest(v), undefined, String(v));
  });
});
