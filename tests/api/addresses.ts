// Where a test principal says it is (`CF-Connecting-IP`). githost sheds anonymous and sign-in
// requests by address (apps/auth/src/public.ts, packages/lib/src/client-ip.ts), as it should in
// production, where every person comes from an address of their own. A local system sees every
// request from 127.0.0.1, so a whole run would spend one address's limit for everyone. Each
// credential gets its own address instead, the same one each time. On a deployed host Cloudflare
// sets the header itself and a client's is ignored, so this changes nothing there.
import { createHash } from "node:crypto";

/** An address of `key`'s own (a token, a session), in 198.19.0.0/16 (RFC 2544's, for tests). */
export function addressOf(key: string): string {
  const h = createHash("sha256").update(key).digest();
  return `198.19.${h[0]! % 256}.${(h[1]! % 254) + 1}`;
}

/** `headers` with the caller's own address, unless they name one (limits.ts sets its own). */
export function withAddress(
  headers: Record<string, string>,
  key: string | null,
): Record<string, string> {
  if (key === null || key === "") return headers;
  if (Object.keys(headers).some((k) => k.toLowerCase() === "cf-connecting-ip"))
    return headers;
  return { "cf-connecting-ip": addressOf(key), ...headers };
}
