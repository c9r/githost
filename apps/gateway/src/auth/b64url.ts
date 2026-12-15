// base64url without padding, as tokens carry it (jobtoken.ts, ci/dispatchtoken.ts, engine-auth.ts).
// No imports, so modules every app loads (budget.ts, through engine-auth.ts) can use it.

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
