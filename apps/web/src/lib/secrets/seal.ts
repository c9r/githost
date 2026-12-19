// libsodium's sealed box (crypto_box_seal), as `gh secret set` seals a value to a level's public key and
// GitHub's PUT takes it: an ephemeral X25519 pair, the nonce BLAKE2b-24 over both public keys, then
// XSalsa20-Poly1305, sent as the ephemeral public key followed by the box. The repo Worker opens it with
// the same construction (apps/repo/src/ci/ci-secrets-ops.ts sealOpen). Runs in the browser, so a value
// typed on a Settings page leaves it sealed.
import { blake2b } from "@noble/hashes/blake2.js";
import nacl from "tweetnacl";

const fromBase64 = (s: string): Uint8Array =>
  Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
function toBase64(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

/** `value` sealed to `publicKey` (GitHub's base64 `key`), as base64: GitHub's `encrypted_value`. */
export function sealValue(value: string, publicKey: string): string {
  const pk = fromBase64(publicKey);
  if (pk.length !== nacl.box.publicKeyLength)
    throw new Error("not a sealed-box public key");
  const e = nacl.box.keyPair();
  const both = new Uint8Array(2 * nacl.box.publicKeyLength);
  both.set(e.publicKey);
  both.set(pk, nacl.box.publicKeyLength);
  const nonce = blake2b(both, { dkLen: nacl.box.nonceLength });
  const box = nacl.box(new TextEncoder().encode(value), nonce, pk, e.secretKey);
  const out = new Uint8Array(e.publicKey.length + box.length);
  out.set(e.publicKey);
  out.set(box, e.publicKey.length);
  return toBase64(out);
}
