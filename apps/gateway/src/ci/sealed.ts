// libsodium sealed boxes (crypto_box_seal), as GitHub's secrets API uses: a client encrypts a
// secret to the repository's public key (`GET actions/secrets/public-key`), and only the Repo
// DO, which holds the private key, can open it. Format: ephemeral public key (32) || box,
// where box = crypto_box(m, nonce = BLAKE2b-192(epk || pk), epk, sk) = XSalsa20-Poly1305 under
// HSalsa20(X25519(sk, epk)).
//
// Libraries (pure JS, no WASM): tweetnacl for X25519 + XSalsa20-Poly1305 (`box`), and
// @noble/hashes for BLAKE2b, which tweetnacl lacks.

import nacl from "tweetnacl";
import { blake2b } from "@noble/hashes/blake2.js";

export const KEY_BYTES = nacl.box.publicKeyLength; // 32
const OVERHEAD = KEY_BYTES + nacl.box.overheadLength; // 48

function nonceFor(epk: Uint8Array, pk: Uint8Array): Uint8Array {
  const both = new Uint8Array(epk.length + pk.length);
  both.set(epk);
  both.set(pk, epk.length);
  return blake2b(both, { dkLen: nacl.box.nonceLength });
}

export function newKeyPair(): { publicKey: Uint8Array; secretKey: Uint8Array } {
  return nacl.box.keyPair.fromSecretKey(
    crypto.getRandomValues(new Uint8Array(KEY_BYTES)),
  );
}

/** crypto_box_seal_open: the plaintext, or undefined if it wasn't sealed to `pk`. */
export function sealOpen(
  c: Uint8Array,
  pk: Uint8Array,
  sk: Uint8Array,
): Uint8Array | undefined {
  if (c.length < OVERHEAD) return undefined;
  const epk = c.subarray(0, KEY_BYTES);
  return (
    nacl.box.open(c.subarray(KEY_BYTES), nonceFor(epk, pk), epk, sk) ??
    undefined
  );
}

/** crypto_box_seal (what `gh secret set` does); used by tests. */
export function seal(m: Uint8Array, pk: Uint8Array): Uint8Array {
  const e = nacl.box.keyPair();
  const box = nacl.box(m, nonceFor(e.publicKey, pk), pk, e.secretKey);
  const out = new Uint8Array(KEY_BYTES + box.length);
  out.set(e.publicKey);
  out.set(box, KEY_BYTES);
  return out;
}

export const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
export const unb64 = (s: string): Uint8Array | undefined => {
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
};
