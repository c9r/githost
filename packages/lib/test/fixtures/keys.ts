// TEST-ONLY claims keys. Ed25519 pairs made once with node:crypto (generateKeyPairSync("ed25519"))
// for tests, fixtures and apps/gateway/vitest.config.ts, and committed so a fixture's signature
// stays the same bytes run after run. Their private halves are public by being here: nothing but a
// test may ever list them. scripts/serve.ts and scripts/selfhost.ts make real ones
// (scripts/claims-keys.ts).

/** A private Ed25519 JWK, with its kid. */
interface TestJwk {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly d: string;
  readonly x: string;
  readonly kid: string;
}

/** A CLAIMS_SIGNING_KEY secret's shape: the issuer and its key. */
interface TestSigningKey {
  readonly iss: "auth" | "repo" | "api";
  readonly jwk: TestJwk;
}

const jwk = (kid: string, d: string, x: string): TestJwk => ({
  kty: "OKP",
  crv: "Ed25519",
  d,
  x,
  kid,
});

/** The test keys by role: each issuer's current key, auth's previous one, and one no config lists. */
const TEST_KEYS = {
  auth: {
    iss: "auth",
    jwk: jwk(
      "auth-test-1",
      "S9MNzDptR8JCCIpokonGdB9qOVlFCiykVaTus_EUE34",
      "hAcTwHPcAkF0_jHsQT3NCgjojTPhqQaoroSubf-t6KA",
    ),
  },
  /** auth's key before a rotation: still listed, so its seals open until it's dropped. */
  authPrevious: {
    iss: "auth",
    jwk: jwk(
      "auth-test-0",
      "s6KD1wXxhi8MtN_foUgUQUd2dTodDmM0wgrl6bVCFZk",
      "CGt2b3MWeYVYiu93YTpzMC1__9KubwyVNGqffLz9acU",
    ),
  },
  repo: {
    iss: "repo",
    jwk: jwk(
      "repo-test-1",
      "SMNviIki_2CchwiBNk8hD4L_DK3ilArho-hGWbJbPws",
      "kIfOC_v4smYp7071Le5oTpkpTKxyQNFYkd7ghEUZW7k",
    ),
  },
  api: {
    iss: "api",
    jwk: jwk(
      "api-test-1",
      "4nOZ-MXVWmGP354yOd0vqpDHlBE_cKeCEMsl3SfYVRg",
      "RIKAl37JT7Drt129kulcvnqA4DAfKy4TOziTbcQsJjI",
    ),
  },
  /** Signs as auth with a key CLAIMS_ISSUERS doesn't list: what a stolen-name signer could make. */
  authUnlisted: {
    iss: "auth",
    jwk: jwk(
      "auth-unlisted",
      "iyNNjCgn0TXWoGlNAKxgoEHfYKqWKZiVlutJynfFxIs",
      "gVfHH9p89DJmbVIHlhna3lUZmKuX8t3onUPiqSa07b4",
    ),
  },
} as const satisfies Record<string, TestSigningKey>;

type TestKeyName = keyof typeof TEST_KEYS;

/** `name`'s CLAIMS_SIGNING_KEY secret, as a Worker holds it. */
function testSigningKey(name: TestKeyName): string {
  return JSON.stringify(TEST_KEYS[name]);
}

/** The CLAIMS_ISSUERS var every test Worker holds: the public halves of all but the unlisted key. */
const TEST_CLAIMS_ISSUERS: string = JSON.stringify({
  auth: [TEST_KEYS.auth, TEST_KEYS.authPrevious].map(({ jwk: k }) => ({
    kid: k.kid,
    x: k.x,
  })),
  repo: [{ kid: TEST_KEYS.repo.jwk.kid, x: TEST_KEYS.repo.jwk.x }],
  api: [{ kid: TEST_KEYS.api.jwk.kid, x: TEST_KEYS.api.jwk.x }],
});

export type { TestKeyName };
export { TEST_CLAIMS_ISSUERS, TEST_KEYS, testSigningKey };
