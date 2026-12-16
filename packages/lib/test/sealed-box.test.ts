import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { x25519Ring } from "../../../config/keys.ts";
import { canSeal, openBox, sealBox } from "../src/sealed-box.ts";

const ring = x25519Ring("k1");
const PRIVATE = JSON.stringify(ring.ring);
const PUBLIC = JSON.stringify(ring.public);
const SECRET = "sk-ant-api03-a-stand-in-é";
const HERE = "claude-key a7";

void describe("a sealed box", () => {
  void it("opens with the private key, for what it was bound to", async () => {
    const box = await sealBox(PUBLIC, HERE, SECRET);
    assert.equal(await openBox(PRIVATE, HERE, box), SECRET);
    assert.ok(!box.includes(SECRET));
  });

  void it("is another box each time", async () => {
    const [a, b] = await Promise.all([
      sealBox(PUBLIC, HERE, SECRET),
      sealBox(PUBLIC, HERE, SECRET),
    ]);
    assert.notEqual(a, b);
  });

  void it("doesn't open for another account, with another key, or changed", async () => {
    const box = await sealBox(PUBLIC, HERE, SECRET);
    assert.equal(await openBox(PRIVATE, "claude-key a8", box), undefined);
    const other = JSON.stringify(x25519Ring("k1").ring);
    assert.equal(await openBox(other, HERE, box), undefined);
    const parts = box.split(".");
    const body = parts[4] ?? "";
    parts[4] = (body.startsWith("A") ? "B" : "A") + body.slice(1);
    assert.equal(await openBox(PRIVATE, HERE, parts.join(".")), undefined);
    for (const bad of [
      "",
      "b1",
      "b1.k1.a.b.c",
      box + ".x",
      "b2" + box.slice(2),
    ])
      assert.equal(await openBox(PRIVATE, HERE, bad), undefined, bad);
  });

  void it("seals to the first key listed, and opens an older one while it's in the ring", async () => {
    const next = x25519Ring("k2");
    const publicKeys = JSON.stringify({ ...next.public, ...ring.public });
    const privateKeys = JSON.stringify([...next.ring, ...ring.ring]);
    const old = await sealBox(PUBLIC, HERE, SECRET);
    const box = await sealBox(publicKeys, HERE, SECRET);
    assert.equal(box.split(".")[1], "k2");
    assert.equal(await openBox(privateKeys, HERE, box), SECRET);
    assert.equal(await openBox(privateKeys, HERE, old), SECRET);
    assert.equal(await openBox(PRIVATE, HERE, box), undefined);
  });

  void it("isn't made with no public key", async () => {
    for (const none of ["", "{}", "[]", '{"k1":{}}']) {
      assert.equal(canSeal(none), false, none);
      await assert.rejects(sealBox(none, HERE, SECRET), /no public key/);
    }
    assert.equal(canSeal(PUBLIC), true);
  });
});
