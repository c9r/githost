// githost's own raw tokens where they shouldn't be: in a transcript, or in pushed history (program
// projects/platform/issues/secret-scanning.md). A token's text is `gh<kind>_` + 43 base64url
// characters + `.` + version + `.` + account id (apps/auth/src/credential/credential.ts, mintToken),
// so a match names the one account that can tell whether it's live, and revoke it.
//
// Bytes are scanned as bytes: offsets are the caller's, so a redaction keeps every byte where it
// was. A match's text is handed only to what revokes it, and never logged.

/** A token found: where it starts and ends in what was scanned, its text and its account. */
interface Leak {
  readonly start: number;
  readonly end: number;
  readonly token: string;
  readonly accountId: number;
}

/**
 * One token's shape, whatever comes before it: kinds as auth mints them (`o` is a web session's, `w`
 * an agent's browser session, `b` the one-time code that opens one), the account id at most 16 digits
 * and not followed by another. Nothing is asked of the character before:
 * in a transcript a token often follows an escape's last letter (`\u001b[32m`, an escaped `\n`), and
 * the rest of the shape is specific enough alone.
 */
const LEAK =
  /gh[pourcanwb]_[A-Za-z0-9_-]{43}\.[1-9][0-9]{0,5}\.([1-9][0-9]{0,15})(?![0-9])/g;

/** The longest a token's text is: `ghp_`, the secret, `.` and 6 digits, `.` and 16 digits. */
const MAX_TOKEN = 4 + 43 + 1 + 6 + 1 + 16;

/**
 * What to keep of a stream's end for the next piece's scan: one byte short of the longest token, so
 * a token split across two pieces is whole in one of the scans.
 */
const LEAK_TAIL = MAX_TOKEN - 1;

/** Where a token's secret starts within it (past `gh<kind>_`), and how long it is. */
const SECRET_AT = 4;
const SECRET_LENGTH = 43;

/** Most leaks one scan returns: past it, `more` says so. */
const MAX_LEAKS = 32;

const latin1 = new TextDecoder("latin1");

/**
 * The tokens in `bytes`, at most `limit`: each byte read as one character, so offsets are byte
 * offsets. `more`: there were others past the last. A redaction asks for all of them (Infinity):
 * `bytes` bounds how many there can be.
 */
function findLeaks(
  bytes: Uint8Array,
  limit: number = MAX_LEAKS,
): {
  readonly leaks: readonly Leak[];
  readonly more: boolean;
} {
  const text = latin1.decode(bytes);
  const leaks: Leak[] = [];
  for (const m of text.matchAll(LEAK)) {
    if (leaks.length >= limit) return { leaks, more: true };
    leaks.push({
      start: m.index,
      end: m.index + m[0].length,
      token: m[0],
      accountId: Number(m[1]),
    });
  }
  return { leaks, more: false };
}

/** `bytes` with each leak's secret written over with `*`, byte for byte: the rest stays. */
function redact(bytes: Uint8Array, leaks: readonly Leak[]): Uint8Array {
  if (leaks.length === 0) return bytes;
  const out = bytes.slice();
  for (const l of leaks)
    out.fill(0x2a, l.start + SECRET_AT, l.start + SECRET_AT + SECRET_LENGTH);
  return out;
}

export type { Leak };
export { findLeaks, redact, LEAK_TAIL, MAX_LEAKS, MAX_TOKEN };
