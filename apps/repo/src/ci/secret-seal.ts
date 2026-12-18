// GitHub's sealed box for secrets (libsodium's crypto_box_seal: X25519 and XSalsa20-Poly1305, its nonce
// BLAKE2b's), as `gh secret set` seals a value to a level's public key. Every store that takes GitHub's
// `{encrypted_value, key_id}` opens with sealOpen; a caller of githost's own that holds a value in clear (the
// pages' server) seals with sealTo first, so a PUT is always GitHub's (MECHANISMS.md §9, "GitHub's sealed
// PUT only").
import { blake2b } from "@noble/hashes/blake2.js";
import nacl from "tweetnacl";

const KEY_BYTES = nacl.box.publicKeyLength;
const OVERHEAD = KEY_BYTES + nacl.box.overheadLength;

function nonceFor(epk: Uint8Array, pk: Uint8Array): Uint8Array {
  const both = new Uint8Array(epk.length + pk.length);
  both.set(epk);
  both.set(pk, epk.length);
  return blake2b(both, { dkLen: nacl.box.nonceLength });
}

/** crypto_box_seal_open: the plaintext, or undefined if it wasn't sealed to `pk`. */
function sealOpen(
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

/** crypto_box_seal, what `gh secret set` does (tests seal with it). */
function sealTo(m: Uint8Array, pk: Uint8Array): Uint8Array {
  const e = nacl.box.keyPair();
  const box = nacl.box(m, nonceFor(e.publicKey, pk), pk, e.secretKey);
  const out = new Uint8Array(KEY_BYTES + box.length);
  out.set(e.publicKey);
  out.set(box, KEY_BYTES);
  return out;
}

const b64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b));
const unb64 = (s: string): Uint8Array | undefined => {
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
};

/** `value` sealed to a level's public key (`key`, base64) as GitHub's API takes it: base64. */
const sealValue = (value: string, key: string): string | undefined => {
  const pk = unb64(key);
  return pk === undefined || pk.length !== KEY_BYTES
    ? undefined
    : b64(sealTo(new TextEncoder().encode(value), pk));
};

export { b64, sealOpen, sealTo, sealValue, unb64 };
