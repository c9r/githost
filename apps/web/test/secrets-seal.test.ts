// The browser's sealing (lib/secrets/seal.ts) opens with libsodium's crypto_box_seal_open, as the repo
// Worker opens a value gh sent: the same nonce, the same box, the ephemeral key first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { blake2b } from "@noble/hashes/blake2.js";
import nacl from "tweetnacl";
import { sealValue } from "../src/lib/secrets/seal.ts";

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

function open(
  sealed: string,
  pk: Uint8Array,
  sk: Uint8Array,
): string | undefined {
  const c = new Uint8Array(Buffer.from(sealed, "base64"));
  const epk = c.subarray(0, 32);
  const both = new Uint8Array(64);
  both.set(epk);
  both.set(pk, 32);
  const m = nacl.box.open(
    c.subarray(32),
    blake2b(both, { dkLen: 24 }),
    epk,
    sk,
  );
  return m === null ? undefined : new TextDecoder().decode(m);
}

void test("a sealed value opens with the level's private key, and only with it", () => {
  const pair = nacl.box.keyPair();
  const value = "sk-ant-é\nline two";
  const sealed = sealValue(value, b64(pair.publicKey));
  assert.equal(open(sealed, pair.publicKey, pair.secretKey), value);
  const other = nacl.box.keyPair();
  assert.equal(open(sealed, other.publicKey, other.secretKey), undefined);
  assert.notEqual(
    sealValue(value, b64(pair.publicKey)),
    sealed,
    "each seal uses a fresh key",
  );
});

void test("a key that isn't 32 bytes is refused, not sealed to", () => {
  assert.throws(() => sealValue("x", b64(new Uint8Array(16))));
});
