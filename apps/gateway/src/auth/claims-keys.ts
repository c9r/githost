// The claims seal's key (auth/claims.ts). Only claims-mint.ts and claims-auth.ts import this
// (.oxlintrc.json): with the key, any module could sign a seal by hand and step around mintClaims's
// boundary.
import type { CryptoKey } from "@cloudflare/workers-types";
import { HttpError } from "../util/http-error";
import type * as Claims from "./claims";

/** The label the seal's key is derived under: no other derived key (the containers') shares it. */
const CLAIMS_LABEL = "githost/claims/v1";

const encoder = new TextEncoder();
const derived = new Map<string, Promise<CryptoKey>>();

/**
 * HMAC-SHA256(secret, CLAIMS_LABEL) as an HMAC key, as ci/dispatchtoken.ts derives its keys (one
 * HMAC under a fixed label is HKDF's extract-and-expand for a 32-byte key): never the secret
 * itself, so a holder of another key derived from it can't mint. Cached per secret, set before the
 * first await so concurrent first calls share one derivation; a failure isn't kept.
 */
function deriveClaimsKey(secret: string): Promise<CryptoKey> {
  const cached = derived.get(secret);
  if (cached !== undefined) return cached;
  const promise = (async () => {
    const base = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const raw = await crypto.subtle.sign(
      "HMAC",
      base,
      encoder.encode(CLAIMS_LABEL),
    );
    return await crypto.subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
  })();
  derived.set(secret, promise);
  void promise.catch(() => derived.delete(secret));
  return promise;
}

/**
 * The keys seals are minted with (the first) and opened with (any). Without INTERNAL_SECRET nothing
 * is minted or opened: an HttpError 500, so every Domain call fails closed.
 *
 * plat-d1's two-slot rotation changes only this function: one key per accepted secret
 * (acceptedSecrets), the current first.
 */
async function claimsKeys(
  env: Claims.SecretEnv,
): Promise<readonly CryptoKey[]> {
  const secret = env.INTERNAL_SECRET;
  if (secret === undefined || secret === "")
    throw new HttpError({
      status: 500,
      type: "no-claims-key",
      message: "INTERNAL_SECRET is unset, so no seal can be minted or opened",
    });
  return [await deriveClaimsKey(secret)];
}

export { CLAIMS_LABEL, claimsKeys };
