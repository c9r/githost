// repo's sender code: service claims, grants and job tokens, signed with the repo Worker's own
// Ed25519 key (SERVICE_KEYS, secrets.md: its current private JWK). Only Domain sender modules import this one (the
// lint boundary). A seal is never stored: it's minted per call and lives 60 seconds.
import type { JsonWebKey } from "@cloudflare/workers-types";
import type { Claims } from "../lib/claims.ts";

interface MintParams {
  readonly sub: Claims;
  /** The objects it's addressed to: `t<id>`, `r<id>`. */
  readonly aud: readonly string[];
  /** The request or message it serves, for the logs. */
  readonly rid: string;
  readonly ttlMs?: number | undefined;
}

const SEAL_MS = 60_000;

interface SigningKey {
  readonly kid: string;
  readonly key: CryptoKey;
}

const keys = new Map<string, Promise<SigningKey>>();

function signingKey(jwk: string): Promise<SigningKey> {
  const cached = keys.get(jwk);
  if (cached !== undefined) return cached;
  const made = (async () => {
    const parsed: unknown = JSON.parse(jwk);
    const kid: unknown =
      typeof parsed === "object" && parsed !== null
        ? Reflect.get(parsed, "kid")
        : undefined;
    if (typeof kid !== "string") throw new Error("SERVICE_KEYS has no kid");
    const key = await crypto.subtle.importKey(
      "jwk",
      // Validated by importKey itself: a malformed JWK throws here.
      parsed as JsonWebKey,
      { name: "Ed25519" },
      false,
      ["sign"],
    );
    return { kid, key };
  })();
  keys.set(jwk, made);
  return made;
}

const b64url = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** A v2 seal signed as `repo`. */
async function mintRepoSeal(jwk: string, p: MintParams): Promise<string> {
  const { kid, key } = await signingKey(jwk);
  const payload = b64url(
    new TextEncoder().encode(
      JSON.stringify({
        v: 2,
        iss: "repo",
        kid,
        sub: p.sub,
        aud: p.aud,
        exp: Date.now() + (p.ttlMs ?? SEAL_MS),
        rid: p.rid,
      }),
    ),
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "Ed25519" },
      key,
      new TextEncoder().encode("v2." + payload),
    ),
  );
  return "v2." + payload + "." + b64url(signature);
}

export type { MintParams };
export { mintRepoSeal };
