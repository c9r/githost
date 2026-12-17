// The provider's side of a sign-in, against a stubbed provider: what Google's answers prove about
// an address, and a provider that can't be reached. tests/signin can't reach either: Google's
// issuer is fixed, so no mock stands in for it on a served instance.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { SignInError, authorizeUrl, finish } from "../src/signin/oidc.ts";
import { GOOGLE_ISSUER, type Provider } from "../src/signin/providers.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const google: Provider = {
  provider: "google",
  clientId: "client",
  clientSecret: "secret",
  kind: "oidc",
  name: "Google",
  issuer: GOOGLE_ISSUER,
};

/** Discovery is cached by issuer for a while: each test asks at a time past the last one's. */
let now = Date.now();
const later = (): number => (now += 48 * 3_600_000);

const callback = (at: number) => ({
  code: "code",
  redirectUri: "https://githost.test/signin/google/callback",
  verifier: "verifier",
  nonce: "nonce",
  now: at,
});

const urlOf = (input: string | URL | Request): string =>
  input instanceof Request ? input.url : input.toString();

const b64url = (value: object): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** Google answering with an ID token for `claims`, signed by its published key. */
async function googleSays(
  at: number,
  claims: Readonly<Record<string, unknown>>,
): Promise<void> {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const signed =
    b64url({ alg: "RS256", kid: "k" }) +
    "." +
    b64url({
      iss: GOOGLE_ISSUER,
      aud: "client",
      sub: "g-1",
      nonce: "nonce",
      iat: Math.floor(at / 1000),
      exp: Math.floor(at / 1000) + 600,
      ...claims,
    });
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    pair.privateKey,
    new TextEncoder().encode(signed),
  );
  const answers: Readonly<Record<string, object>> = {
    [GOOGLE_ISSUER + "/.well-known/openid-configuration"]: {
      issuer: GOOGLE_ISSUER,
      authorization_endpoint: GOOGLE_ISSUER + "/auth",
      token_endpoint: GOOGLE_ISSUER + "/token",
      jwks_uri: GOOGLE_ISSUER + "/jwks",
    },
    [GOOGLE_ISSUER + "/token"]: {
      id_token: signed + "." + Buffer.from(signature).toString("base64url"),
    },
    [GOOGLE_ISSUER + "/jwks"]: {
      keys: [{ ...jwk, kid: "k", alg: "RS256", use: "sig" }],
    },
  };
  globalThis.fetch = (input) => {
    const url = urlOf(input);
    const answer = answers[url];
    return answer === undefined
      ? Promise.reject(new Error("unexpected " + url))
      : Promise.resolve(Response.json(answer));
  };
}

void describe("Google's word on an address", () => {
  const cases: readonly {
    readonly what: string;
    readonly claims: Readonly<Record<string, unknown>>;
    readonly email: string | null;
  }[] = [
    {
      what: "a company address on a personal account (no hd) proves nothing",
      claims: { email: "mallory@acme.test", email_verified: true },
      email: null,
    },
    {
      what: "an address at another company's Workspace proves nothing",
      claims: { email: "m@acme.test", email_verified: true, hd: "other.test" },
      email: null,
    },
    {
      what: "the company's own Workspace proves it",
      claims: { email: "bob@acme.test", email_verified: true, hd: "acme.test" },
      email: "bob@acme.test",
    },
    {
      what: "a gmail.com address needs no Workspace",
      claims: { email: "bob@gmail.com", email_verified: true },
      email: "bob@gmail.com",
    },
    {
      what: "an unverified address proves nothing, whatever its Workspace",
      claims: {
        email: "bob@acme.test",
        email_verified: false,
        hd: "acme.test",
      },
      email: null,
    },
  ];
  for (const { what, claims, email } of cases)
    void it(what, async () => {
      const at = later();
      await googleSays(at, claims);
      assert.equal((await finish(google, callback(at))).email, email);
    });
});

void describe("a provider that can't be reached", () => {
  const unreachable = (error: unknown): boolean =>
    error instanceof SignInError && error.code === "provider";

  void it("is the provider's failure at the start, so the sign-in page says so", async () => {
    globalThis.fetch = () => Promise.reject(new TypeError("fetch failed"));
    await assert.rejects(
      authorizeUrl(google, {
        redirectUri: "https://githost.test/signin/google/callback",
        state: "state",
        nonce: "nonce",
        challenge: "challenge",
        now: later(),
      }),
      unreachable,
    );
  });

  void it("is the provider's failure at the code exchange too", async () => {
    const at = later();
    await googleSays(at, {});
    const answering = globalThis.fetch;
    globalThis.fetch = (input, init) =>
      urlOf(input).endsWith("/token")
        ? Promise.reject(new DOMException("timed out", "TimeoutError"))
        : answering(input, init);
    await assert.rejects(finish(google, callback(at)), unreachable);
  });
});
