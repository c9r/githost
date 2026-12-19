// Fixed Ed25519 test keys, for tests only: one per issuer the repo suite needs. Generated once;
// production keys come from secrets (design/secrets.md), and serve makes fresh ones each start.
const AUTH_PRIVATE = {
  kty: "OKP",
  crv: "Ed25519",
  x: "qIKUTy2zOWp5Xgb9EK14FarDOXIdVJ3BUA8skPfUTYU",
  d: "dwlxTNzcuqFUoRXL5vylLz4Gcz8z3BYSfRtH9683UdE",
  kid: "auth-test",
};
const AUTH_PUBLIC = {
  kty: "OKP",
  crv: "Ed25519",
  x: "qIKUTy2zOWp5Xgb9EK14FarDOXIdVJ3BUA8skPfUTYU",
  kid: "auth-test",
};
const REPO_PRIVATE = {
  kty: "OKP",
  crv: "Ed25519",
  x: "klWObsDw1EXmXDbQXci2fQSaqJ4uDxPug_NvZiNxKgI",
  d: "_i1Cm-kgNamAwW5O5XgRWYd3zBGI8ZJPHURjhE_8D0c",
  kid: "repo-test",
};
const REPO_PUBLIC = {
  kty: "OKP",
  crv: "Ed25519",
  x: "klWObsDw1EXmXDbQXci2fQSaqJ4uDxPug_NvZiNxKgI",
  kid: "repo-test",
};
const API_PRIVATE = {
  kty: "OKP",
  crv: "Ed25519",
  x: "lNOicBo-6EpToXQDA_8rLUszAk49zFcgaSBwoWVBT7s",
  d: "lTI2rnU3IZkkrt6NUjoFyAMIi96gIcK3iGKjnHXQz5M",
  kid: "api-test",
};
const API_PUBLIC = {
  kty: "OKP",
  crv: "Ed25519",
  x: "lNOicBo-6EpToXQDA_8rLUszAk49zFcgaSBwoWVBT7s",
  kid: "api-test",
};

const GIT_PRIVATE = {
  kty: "OKP",
  crv: "Ed25519",
  x: "CC8u4_wlY1BeMMZdyQz7njIrr7LDJ-8AzNW5ZYPpVJ0",
  d: "0O0gy1XOP0D_huqXBp3UtuB32nKP5_iFlFBeL0my-aE",
  kid: "git-test",
};
const GIT_PUBLIC = {
  kty: "OKP",
  crv: "Ed25519",
  x: "CC8u4_wlY1BeMMZdyQz7njIrr7LDJ-8AzNW5ZYPpVJ0",
  kid: "git-test",
};

const WEB_PRIVATE = {
  kty: "OKP",
  crv: "Ed25519",
  x: "LULdb8bu8lGE8zsBR2FMQUH62_BviICCqlTn8C_w87w",
  d: "AaHTqnBmDsPqGi-GGJVx7k-zHnLcVSvixnaMHOkya2Q",
  kid: "web-test",
};
const WEB_PUBLIC = {
  kty: "OKP",
  crv: "Ed25519",
  x: "LULdb8bu8lGE8zsBR2FMQUH62_BviICCqlTn8C_w87w",
  kid: "web-test",
};

const MCP_PRIVATE = {
  kty: "OKP",
  crv: "Ed25519",
  x: "v0QpzZAZrNKMlKihhF1t9FHht43Qx2SKJE1nC4Vyj-g",
  d: "dMJr56ECtPQsvl3IsZ-YLFPXOoAM0q36eiGs40Im_ZE",
  kid: "mcp-test",
};
const MCP_PUBLIC = {
  kty: "OKP",
  crv: "Ed25519",
  x: "v0QpzZAZrNKMlKihhF1t9FHht43Qx2SKJE1nC4Vyj-g",
  kid: "mcp-test",
};
const WEB_PRIVATE = {
  kty: "OKP",
  crv: "Ed25519",
  x: "CreHQh8QrKRkV9LOFNHxcjy9KJ3a_JOEJm_WWt-DQrA",
  d: "xNmxHuEKYJ8wi52vYMYbKXpxxwEVMcmNaKrRBzhOEqI",
  kid: "web-test",
};
const WEB_PUBLIC = {
  kty: "OKP",
  crv: "Ed25519",
  x: "CreHQh8QrKRkV9LOFNHxcjy9KJ3a_JOEJm_WWt-DQrA",
  kid: "web-test",
};
const ENGINE_PRIVATE = {
  kty: "OKP",
  crv: "Ed25519",
  x: "mX6oQ0PxdlTiXrOVjcYzEi72uyzOl_IMoepx8FWEo-8",
  d: "vA3dJAA9UuSZWtNUhYTisPQs3szqAdj5QcWdG7IqKRE",
  kid: "engine-test",
};
const ENGINE_PUBLIC = {
  kty: "OKP",
  crv: "Ed25519",
  x: "mX6oQ0PxdlTiXrOVjcYzEi72uyzOl_IMoepx8FWEo-8",
  kid: "engine-test",
};
/** What saved keys are sealed to, and what opens them: the engine's alone outside tests. */
const BOX_X = "7_iUq6f5JFO9SlY-SLf9Ha7uBsjPeUEJdRtkPcmmEnk";
const BOX_D = "SAxeYHrRnHAH8cSRW6WR2sqdbsCXk2AmQ6EkJdRsLHk";

/** A private ring as a SERVICE_KEYS or PRINCIPAL_KEYS secret holds it: `[{kid, privateJwk}]`. */
const ring = (jwk: {
  readonly kty: string;
  readonly crv: string;
  readonly x: string;
  readonly d: string;
  readonly kid: string;
}): string =>
  JSON.stringify([
    {
      kid: jwk.kid,
      privateJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, d: jwk.d },
    },
  ]);

/**
 * Private rings (auth's key signs its principal seals and its service claims alike, here only) and
 * the public keys every verifier holds.
 */
const TEST_KEYS = {
  authPrivate: ring(AUTH_PRIVATE),
  repoPrivate: ring(REPO_PRIVATE),
  apiPrivate: ring(API_PRIVATE),
  gitPrivate: ring(GIT_PRIVATE),
  mcpPrivate: ring(MCP_PRIVATE),
  webPrivate: ring(WEB_PRIVATE),
  enginePrivate: ring(ENGINE_PRIVATE),
  boxPrivate: JSON.stringify([
    {
      kid: "box-test",
      privateJwk: { kty: "OKP", crv: "X25519", x: BOX_X, d: BOX_D },
    },
  ]),
  boxPublic: JSON.stringify({
    "box-test": { kty: "OKP", crv: "X25519", x: BOX_X },
  }),
  principalPublic: JSON.stringify({ [AUTH_PUBLIC.kid]: AUTH_PUBLIC }),
  servicePublic: JSON.stringify({
    auth: { [AUTH_PUBLIC.kid]: AUTH_PUBLIC },
    repo: { [REPO_PUBLIC.kid]: REPO_PUBLIC },
    api: { [API_PUBLIC.kid]: API_PUBLIC },
    web: { [WEB_PUBLIC.kid]: WEB_PUBLIC },
    git: { [GIT_PUBLIC.kid]: GIT_PUBLIC },
    mcp: { [MCP_PUBLIC.kid]: MCP_PUBLIC },
    web: { [WEB_PUBLIC.kid]: WEB_PUBLIC },
    engine: { [ENGINE_PUBLIC.kid]: ENGINE_PUBLIC },
  }),
};

export { TEST_KEYS };
