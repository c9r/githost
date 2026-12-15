// TEST-ONLY claims keys. Ed25519 pairs made once with node:crypto (generateKeyPairSync("ed25519"))
// for tests and fixtures, and committed so a fixture's signature stays the same bytes run after run.
// Their private halves are public by being here: nothing but a test may ever list them. serve and
// selfhost make real ones (scripts/claims-keys.ts). The shapes are design/secrets.md's: a private
// ring `[{kid, privateJwk}]`, first signs; PRINCIPAL_PUBLIC_KEYS `{kid: publicJwk}`;
// SERVICE_PUBLIC_KEYS `{issuer: {kid: publicJwk}}`.
import type { IssuerName } from "../../src/claims.ts";

/** A private Ed25519 JWK, as a ring entry holds it. */
interface TestPrivateJwk {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly d: string;
  readonly x: string;
}

/** A ring entry. */
interface TestRingEntry {
  readonly kid: string;
  readonly privateJwk: TestPrivateJwk;
}

const entry = (kid: string, d: string, x: string): TestRingEntry => ({
  kid,
  privateJwk: { kty: "OKP", crv: "Ed25519", d, x },
});

/**
 * auth's principal ring after one rotation: k2 signs, and k1 is still listed so its seals open
 * until it's dropped. Its k1 shares a kid with every service ring's k1, as production's will.
 */
const PRINCIPAL_RING: readonly TestRingEntry[] = [
  entry(
    "k2",
    "QoYXnpMq6vTSk9oxPA_QZggwnA_m7aLGFGNcmjRRFjg",
    "-6LsIS8C0s30V800cCf0g7EvPAdkgwGf_n0WwRaSkyk",
  ),
  entry(
    "k1",
    "9fd1cg-8arsrz4vJeNGn7t11aHrHDIlN01wq5SZeJPo",
    "OCuI9Udl97fT69tRAqy3ZRGPvKmdb0zFuKr_k0hHRZI",
  ),
];

/** auth's principal ring before the rotation: k1 signs, as a seal signed then still does. */
const PRINCIPAL_RING_PREVIOUS: readonly TestRingEntry[] =
  PRINCIPAL_RING.slice(1);

/** Each Worker's service ring: k1, a new instance's first. */
const SERVICE_RINGS: Readonly<Record<IssuerName, readonly TestRingEntry[]>> = {
  auth: [
    entry(
      "k1",
      "FBYE_X85HqBm6fXLvVzKFCfBfjeV0OLpxEtLMPW-gHY",
      "ayj0Dhean94f1i9vG7U35mcIPzz1cjJ1qpLYq97Egug",
    ),
  ],
  repo: [
    entry(
      "k1",
      "J8uN2Sn_4O7SOT1WZ1rSdm01W_1y1G9Mlvo4sTDfApQ",
      "7WbRUyLUpCDulG2BOdb9WIqjELKrI9Nf-bQPDRoY1iM",
    ),
  ],
  api: [
    entry(
      "k1",
      "YJuphsWQAo09B4e42aD9wGXFf82Sk8e1yA-h6y3khPc",
      "pa0bOWpYd2FXd-iILnNBDLWGd1NkSf9tgNtikBiHKL0",
    ),
  ],
  mcp: [
    entry(
      "k1",
      "_pt3-ZtV-sFHMrZ7dcvODtIqs2NM2MYGFLkEjKs-A5E",
      "XyRa7VO4mSKM-93HUj6NCdafJciewcVl9x9Q22hUUgY",
    ),
  ],
  web: [
    entry(
      "k1",
      "LJWFcML1Ht878T8myz25uaGJl4doDqstVs4mt8pL-Fc",
      "KMPjXhgm0tnQooG-uLTMFW7BKvFr14NwCSTCST9sAjQ",
    ),
  ],
  git: [
    entry(
      "k1",
      "sEZgZkfnipeuYlCV9zbD2yXTCRXWTy7XqdBbpJXlqDo",
      "JeEmQe0kg_2XfZOu7u7fEapndPEKsv-6SlX2CxwAwZA",
    ),
  ],
  engine: [
    entry(
      "k1",
      "LVFmZYRvFDHDXS-GZaW4FMA2qtNt4ITwNAZagOA9ck0",
      "20kJLfxb21u7KZkq1ro5bSdghXwO1PETln5C2XB7O_U",
    ),
  ],
};

/** A ring no config lists: what a signer with a stolen name but its own key could make. */
const UNLISTED_RING: readonly TestRingEntry[] = [
  entry(
    "k9",
    "BDtWt-9hZKwYuVhe_bbEIMiThL_WZPkbFZVkkWwFIyM",
    "Sit0tBJ7C473lCRCGTlqDSFei3ldZRhVbTKghPQzIK0",
  ),
];

/** A public Ed25519 JWK, as the public vars hold it. */
interface TestPublicJwk {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly x: string;
}

/** A ring's public half, `{kid: publicJwk}`. */
function publicRing(
  ring: readonly TestRingEntry[],
): Record<string, TestPublicJwk> {
  return Object.fromEntries(
    ring.map(({ kid, privateJwk: { kty, crv, x } }) => [kid, { kty, crv, x }]),
  );
}

/** auth's PRINCIPAL_KEYS secret. */
const TEST_PRINCIPAL_KEYS: string = JSON.stringify(PRINCIPAL_RING);
/** auth's PRINCIPAL_KEYS secret before the rotation. */
const TEST_PRINCIPAL_KEYS_PREVIOUS: string = JSON.stringify(
  PRINCIPAL_RING_PREVIOUS,
);
/** A ring no var lists. */
const TEST_UNLISTED_KEYS: string = JSON.stringify(UNLISTED_RING);

/** `role`'s service ring's public half, as SERVICE_PUBLIC_KEYS lists it under the role. */
function testServicePublicRing(
  role: IssuerName,
): Record<string, TestPublicJwk> {
  return publicRing(SERVICE_RINGS[role]);
}

/** `role`'s SERVICE_KEYS secret. */
function testServiceKeys(role: IssuerName): string {
  return JSON.stringify(SERVICE_RINGS[role]);
}

/** The PRINCIPAL_PUBLIC_KEYS var every test Worker holds. */
const TEST_PRINCIPAL_PUBLIC_KEYS: string = JSON.stringify(
  publicRing(PRINCIPAL_RING),
);

/** The SERVICE_PUBLIC_KEYS var every test Worker holds: every role's service ring. */
const TEST_SERVICE_PUBLIC_KEYS: string = JSON.stringify(
  Object.fromEntries(
    Object.entries(SERVICE_RINGS).map(([role, ring]) => [
      role,
      publicRing(ring),
    ]),
  ),
);

export type { TestPublicJwk, TestRingEntry };
export {
  PRINCIPAL_RING as TEST_PRINCIPAL_RING,
  TEST_PRINCIPAL_KEYS,
  TEST_PRINCIPAL_KEYS_PREVIOUS,
  TEST_PRINCIPAL_PUBLIC_KEYS,
  TEST_SERVICE_PUBLIC_KEYS,
  TEST_UNLISTED_KEYS,
  testServiceKeys,
  testServicePublicRing,
};
