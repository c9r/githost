// Claims keys for a new instance or a serve run (program design/secrets.md, "Formats"): auth's
// principal ring, each Worker's own service ring, and the two public vars that list them. Every
// pair is new, and every ring starts at kid "k1". Nothing is derived from INTERNAL_SECRET: only the
// Worker that signs with a ring holds it.
//
// serve calls claimsKeys() at each start, as it makes INTERNAL_SECRET today; selfhost calls it once
// per instance and keeps the result. workerClaimsConfig(keys, role) is what one Worker is given.
// This module only makes keys; their owners (serve: plat-md; selfhost: sh-cfdeploy) wire it in.
import { generateKeyPairSync } from "node:crypto";
import { ISSUER_NAMES, type IssuerName } from "../packages/lib/src/claims.ts";

/** A private Ed25519 JWK, as a ring entry holds it. */
interface PrivateJwk {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly d: string;
  readonly x: string;
}

/** A public Ed25519 JWK, as the public vars hold it. */
interface PublicJwk {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly x: string;
}

/** One ring entry: `{kid, privateJwk}`. */
interface RingEntry {
  readonly kid: string;
  readonly privateJwk: PrivateJwk;
}

/** Every claims key of an instance, each as the secret or var holds it (JSON text). */
export interface ClaimsKeys {
  /** auth's PRINCIPAL_KEYS secret. */
  readonly PRINCIPAL_KEYS: string;
  /** Each Worker's own SERVICE_KEYS secret, by role: every role claimsKeys was asked for. */
  readonly SERVICE_KEYS: Readonly<Partial<Record<IssuerName, string>>>;
  /** The PRINCIPAL_PUBLIC_KEYS var: `{kid: publicJwk}`. */
  readonly PRINCIPAL_PUBLIC_KEYS: string;
  /** The SERVICE_PUBLIC_KEYS var: `{role: {kid: publicJwk}}`. */
  readonly SERVICE_PUBLIC_KEYS: string;
}

/** What one Worker is given of an instance's claims keys. */
export interface WorkerClaimsConfig {
  /** SERVICE_KEYS, and for auth PRINCIPAL_KEYS too. */
  readonly secrets: Readonly<Record<string, string>>;
  /** PRINCIPAL_PUBLIC_KEYS and SERVICE_PUBLIC_KEYS: every Worker gets both. */
  readonly vars: Readonly<Record<string, string>>;
}

/** The kid every new ring starts at; a rotation adds k2 and so on. */
export const FIRST_KID = "k1";

/** A fresh Ed25519 pair, as a ring entry with kid `kid`. */
function newEntry(kid: string): RingEntry {
  const { privateKey } = generateKeyPairSync("ed25519");
  const { d, x } = privateKey.export({ format: "jwk" });
  if (d === undefined || x === undefined)
    throw new Error("node:crypto made an Ed25519 key without d or x");
  return { kid, privateJwk: { kty: "OKP", crv: "Ed25519", d, x } };
}

/** A ring's public half: `{kid: publicJwk}`. */
function publicRing(ring: readonly RingEntry[]): Record<string, PublicJwk> {
  return Object.fromEntries(
    ring.map(({ kid, privateJwk: { kty, crv, x } }) => [kid, { kty, crv, x }]),
  );
}

/**
 * New claims keys for an instance: auth's principal ring, a service ring for each of `roles` (every
 * Worker that holds a key, by default), and the public vars listing them, each ring of one key,
 * kid "k1".
 */
export function claimsKeys(
  roles: readonly IssuerName[] = ISSUER_NAMES,
): ClaimsKeys {
  const principal = [newEntry(FIRST_KID)];
  const service = new Map<IssuerName, RingEntry[]>(
    roles.map((role) => [role, [newEntry(FIRST_KID)]]),
  );
  const serviceKeys: Partial<Record<IssuerName, string>> = {};
  const servicePublic: Partial<Record<IssuerName, Record<string, PublicJwk>>> =
    {};
  for (const [role, ring] of service) {
    serviceKeys[role] = JSON.stringify(ring);
    servicePublic[role] = publicRing(ring);
  }
  return {
    PRINCIPAL_KEYS: JSON.stringify(principal),
    SERVICE_KEYS: serviceKeys,
    PRINCIPAL_PUBLIC_KEYS: JSON.stringify(publicRing(principal)),
    SERVICE_PUBLIC_KEYS: JSON.stringify(servicePublic),
  };
}

/**
 * What the Worker `role` is given of `keys`: its own SERVICE_KEYS (and auth its PRINCIPAL_KEYS) as
 * secrets, and both public vars. A role `keys` made no ring for gets none, and a Worker without a
 * key (the router, hooks) only the vars, which it doesn't read.
 */
export function workerClaimsConfig(
  keys: ClaimsKeys,
  role: string,
): WorkerClaimsConfig {
  const secrets: Record<string, string> = {};
  const own = ISSUER_NAMES.find((name) => name === role);
  const service = own === undefined ? undefined : keys.SERVICE_KEYS[own];
  if (service !== undefined) secrets.SERVICE_KEYS = service;
  if (role === "auth") secrets.PRINCIPAL_KEYS = keys.PRINCIPAL_KEYS;
  return {
    secrets,
    vars: {
      PRINCIPAL_PUBLIC_KEYS: keys.PRINCIPAL_PUBLIC_KEYS,
      SERVICE_PUBLIC_KEYS: keys.SERVICE_PUBLIC_KEYS,
    },
  };
}
