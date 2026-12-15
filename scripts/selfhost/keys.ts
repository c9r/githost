// The secrets `pnpm selfhost` makes, by name, and the public vars derived from them (program
// projects/platform/notebooks/design/secrets.md). Which Worker holds a secret is never said here:
// each Worker's resources.ts declares the names it reads, and selfhost gives each declared name a
// value. A secret is either one value per Worker (each Worker's own SERVICE_KEYS) or one value for
// the instance, the same in every Worker that declares it (IMAGE_PROXY_KEYS in web, api and mcp).
//
// Every key is a keyring, the first entry signing or wrapping and every entry verifying or opening:
// - Ed25519: `[{kid, privateJwk}]`, privateJwk `{kty: "OKP", crv: "Ed25519", d, x}` (lib's format,
//   plat-record). Verifiers get the public halves as vars.
// - Symmetric: `[{kid, key}]`, key 32 random bytes in base64.
// Rotation prepends `[new, ...old]` with the next kid and never drops one: dropping is a later,
// deliberate step (secrets.md, "Rotation, by kind").
//
// Node built-ins only.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { vapidKeysSync } from "../vapid-keys.ts";

/** How a secret is made, and whether each Worker has its own. */
export interface SecretKind {
  /** A new value: a ring's first entry, or the whole secret. */
  make(kid: string): unknown;
  /** Its value is a ring: rotation prepends. Absent, rotation replaces the value. */
  ring?: true;
  /** A ring's kid prefix: "k1", "k2", … unless it says otherwise. */
  kidPrefix?: string;
  /** Each Worker that declares it gets its own value. */
  perWorker?: true;
  /** Why --rotate refuses it, when it does. */
  noRotate?: string;
}

/** An Ed25519 ring entry, as lib reads it. */
export interface Ed25519Entry {
  kid: string;
  privateJwk: { kty: "OKP"; crv: "Ed25519"; d: string; x: string };
}

const ed25519 = (kid: string): Ed25519Entry => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  return {
    kid,
    privateJwk: { kty: "OKP", crv: "Ed25519", d: jwk.d ?? "", x: jwk.x ?? "" },
  };
};
const symmetric = (kid: string) => ({
  kid,
  key: randomBytes(32).toString("base64"),
});
const TWO_DEPLOYS =
  "its rotation takes two deploys in the Workers' order (design/secrets.md), which selfhost doesn't run yet";

/** Every secret selfhost makes. A declared secret not here comes from the operator (providers, Stripe). */
export const KINDS: Readonly<Record<string, SecretKind>> = {
  PRINCIPAL_KEYS: { make: ed25519, ring: true, noRotate: TWO_DEPLOYS },
  SERVICE_KEYS: {
    make: ed25519,
    ring: true,
    perWorker: true,
    noRotate: TWO_DEPLOYS,
  },
  AUTH_SEAL_KEYS: { make: symmetric, ring: true },
  IMAGE_PROXY_KEYS: { make: symmetric, ring: true, noRotate: TWO_DEPLOYS },
  // CI_SECRETS_KEYS' successor keeps its kids, c1 first (design/secrets.md).
  DATA_KEYS: { make: symmetric, ring: true, kidPrefix: "c" },
  // Web Push's pair: a new one unsubscribes every device (docs/selfhost/push.md).
  VAPID_KEYS: { make: () => vapidKeysSync() },
};

/** A new secret of `kind`, as the string Cloudflare stores. */
export function makeSecret(kind: SecretKind): string {
  const v = kind.make(`${kind.kidPrefix ?? "k"}1`);
  return JSON.stringify(kind.ring === true ? [v] : v);
}

/** `ring` with a new first entry under the next kid; every old entry kept. */
export function rotateRing(kind: SecretKind, ring: string): string {
  const old = JSON.parse(ring) as { kid: string }[];
  const prefix = kind.kidPrefix ?? "k";
  const n = Math.max(
    0,
    ...old.map((e) =>
      e.kid.startsWith(prefix)
        ? /^\d+$/.test(e.kid.slice(prefix.length))
          ? Number(e.kid.slice(prefix.length))
          : 0
        : 0,
    ),
  );
  return JSON.stringify([kind.make(`${prefix}${n + 1}`), ...old]);
}

/** An Ed25519 ring's public halves, by kid: `{kid: {kty, crv, x}}`. */
export function publicKeys(ring: string): Record<string, object> {
  return Object.fromEntries(
    (JSON.parse(ring) as Ed25519Entry[]).map((e) => [
      e.kid,
      { kty: "OKP", crv: "Ed25519", x: e.privateJwk.x },
    ]),
  );
}
