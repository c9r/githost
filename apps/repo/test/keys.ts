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

const TEST_KEYS = {
  authPrivate: JSON.stringify(AUTH_PRIVATE),
  repoPrivate: JSON.stringify(REPO_PRIVATE),
  apiPrivate: JSON.stringify(API_PRIVATE),
  principalPublic: JSON.stringify({ [AUTH_PUBLIC.kid]: AUTH_PUBLIC }),
  servicePublic: JSON.stringify({
    auth: { [AUTH_PUBLIC.kid]: AUTH_PUBLIC },
    repo: { [REPO_PUBLIC.kid]: REPO_PUBLIC },
    api: { [API_PUBLIC.kid]: API_PUBLIC },
  }),
};

export { TEST_KEYS };
