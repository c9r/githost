// Minting a claims seal (auth/claims.ts). A principal's, a job's and a runner's seals are minted
// only by the Account Domain's verify routes, after they verify the raw token; service claims only
// through auth/service-claims.ts. .oxlintrc.json lets only those import this module, and
// test/claims.test.ts fails if a route or API module does.
import { OBJECT_NAME } from "../env";
import { HttpError } from "../util/http-error";
import { b64url } from "./b64url";
import {
  type Claims,
  CLAIMS_MS,
  MAX_CLAIMS_CHAIN,
  MAX_CLAIMS_QUEUES,
  MAX_SEAL_AUD,
  MAX_SEAL_BYTES,
  SEAL_PREFIX,
  type Seal,
  type SecretEnv,
} from "./claims";
import { claimsKeys } from "./claims-keys";

const encoder = new TextEncoder();

/** JSON with each object's keys sorted: one byte string per value, whoever built the object. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value))
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  if (typeof value === "object" && value !== null) {
    const entries: [string, unknown][] = Object.entries(value);
    return (
      "{" +
      entries
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => JSON.stringify(key) + ":" + canonicalJson(item))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

/** A mint the caller got wrong: a bug in the minting Domain, so a 500 that names it in the log. */
function badMint(message: string): HttpError {
  return new HttpError({ status: 500, type: "bad-claims", message });
}

/**
 * A seal of `claims` for the objects `aud` names, signed with the first of `keys`: mintClaims with
 * the keys given, so a test can mint under a rotation's other slot. `exp` is this isolate's clock
 * plus CLAIMS_MS; no caller sets it, so none can extend a seal. Refused (HttpError 500): an aud
 * that isn't 1 to MAX_SEAL_AUD object names (env.ts OBJECT_NAME), a chain over MAX_CLAIMS_CHAIN,
 * queues over MAX_CLAIMS_QUEUES, or a seal over MAX_SEAL_BYTES. Over a cap is refused, not cut: a
 * cut chain would name a different chain.
 */
async function mintClaimsWith(
  keys: readonly CryptoKey[],
  claims: Claims,
  aud: readonly string[],
  rid: string,
): Promise<string> {
  const key = keys[0];
  if (key === undefined) throw badMint("no key to mint a seal with");
  if (aud.length === 0 || aud.length > MAX_SEAL_AUD)
    throw badMint(
      "a seal's aud names 1 to " + String(MAX_SEAL_AUD) + " objects",
    );
  for (const name of aud)
    if (!OBJECT_NAME.test(name))
      throw badMint("aud " + JSON.stringify(name) + " isn't an object's name");
  if (
    (claims.kind === "user" ||
      claims.kind === "agent" ||
      claims.kind === "connector") &&
    claims.chain.length > MAX_CLAIMS_CHAIN
  )
    throw badMint("a seal's chain names at most " + String(MAX_CLAIMS_CHAIN));
  if (claims.kind === "runner" && claims.queues.length > MAX_CLAIMS_QUEUES)
    throw badMint("a seal's queues are at most " + String(MAX_CLAIMS_QUEUES));
  const seal: Seal = {
    v: 1,
    claims,
    aud: [...aud],
    exp: Date.now() + CLAIMS_MS,
    rid,
  };
  const body = SEAL_PREFIX + b64url(encoder.encode(canonicalJson(seal)));
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(body)),
  );
  const value = body + "." + b64url(mac);
  if (value.length > MAX_SEAL_BYTES)
    throw badMint("a seal is over " + String(MAX_SEAL_BYTES) + " bytes");
  return value;
}

/** A seal of `claims` for the objects `aud` names (env.ts helpers), good for CLAIMS_MS. */
async function mintClaims(
  env: SecretEnv,
  claims: Claims,
  aud: readonly string[],
  rid: string,
): Promise<string> {
  return await mintClaimsWith(await claimsKeys(env), claims, aud, rid);
}

export { mintClaims, mintClaimsWith };
