// Copied from the gateway (apps/gateway/src/util/utf8.ts).
// A string's length in UTF-8 bytes. Caps on what a claims seal carries (a token's paths and ref
// patterns) are counted in bytes, the unit the seal's size is in: creation (auth/paths.ts,
// patterns.ts), mint (auth/claims-mint.ts) and the bound (auth/claims.ts MAX_SEAL_BYTES) all count
// with this one function, so they can't disagree. Pure: no I/O.

/**
 * `text`'s length in UTF-8 bytes, as TextEncoder would encode it (half a surrogate pair as
 * U+FFFD, 3 bytes), without allocating the encoding.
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
