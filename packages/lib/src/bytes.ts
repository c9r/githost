// Bytes as text: base64url without padding, as tokens and claims carry it (apps/gateway's
// auth/jobtoken.ts, ci/dispatchtoken.ts, engine-auth.ts; claims.ts), and a string's length in UTF-8
// bytes. No imports, so any module of any Worker can use it.

/** Bytes per String.fromCharCode call: spreading a whole claims seal (up to ~86 KiB) overflows the stack. */
const CHUNK = 8192;

/** `b` as a binary string, a chunk at a time. */
function binary(b: Uint8Array): string {
  let out = "";
  for (let i = 0; i < b.length; i += CHUNK)
    out += String.fromCharCode(...b.subarray(i, i + CHUNK));
  return out;
}

export const b64url = (b: Uint8Array) =>
  btoa(binary(b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function unb64url(s: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return undefined;
  try {
    const bin = atob(
      s.replace(/-/g, "+").replace(/_/g, "/") +
        "=".repeat((4 - (s.length % 4)) % 4),
    );
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

/**
 * `text`'s length in UTF-8 bytes, as TextEncoder would encode it (half a surrogate pair as
 * U+FFFD, 3 bytes), without allocating the encoding. Caps on what a claims seal carries (a token's
 * paths and ref patterns) are counted in bytes, the unit the seal's size is in: creation
 * (apps/gateway's auth/paths.ts, patterns.ts), signing (claims-sign.ts) and the bound (claims.ts
 * MAX_SEAL_BYTES) all count with this one function, so they can't disagree.
 */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (
      unit >= 0xd800 &&
      unit <= 0xdbff &&
      i + 1 < text.length &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff
    ) {
      // A whole pair is one code point past U+FFFF: 4 bytes for its 2 units.
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}
