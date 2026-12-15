// Seals for tests, signed with the fixed test keys (test/keys.ts) as their issuer would.
import type { JsonWebKey } from "@cloudflare/workers-types";
import type { Claims, IssuerName } from "../src/lib/claims.ts";

const b64url = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

interface TestSeal {
  readonly iss: IssuerName;
  /** The issuer's private JWK (TEST_KEYS). */
  readonly key: string;
  readonly sub: Claims;
  readonly aud: readonly string[];
  readonly expMs?: number | undefined;
}

async function testSeal(s: TestSeal): Promise<string> {
  const jwk: unknown = JSON.parse(s.key);
  const kid: unknown =
    typeof jwk === "object" && jwk !== null
      ? Reflect.get(jwk, "kid")
      : undefined;
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk as JsonWebKey,
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const payload = b64url(
    new TextEncoder().encode(
      JSON.stringify({
        v: 2,
        iss: s.iss,
        kid,
        sub: s.sub,
        aud: s.aud,
        exp: Date.now() + (s.expMs ?? 60_000),
        rid: "test",
      }),
    ),
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "Ed25519" },
      key,
      new TextEncoder().encode("v2." + payload),
    ),
  );
  return "v2." + payload + "." + b64url(sig);
}

export { testSeal };
