import { test } from "node:test";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import * as KeyPlace from "../src/key-place.ts";
import { KNOWN_KEYS, keyShapeOf, knownKeyFor } from "../src/known-keys.ts";

const may = (host: string, method: string, path: string): string | null => {
  const known = knownKeyFor(host);
  if (known === undefined) throw new Error(host);
  const verdict = KeyPlace.judge(known.where, {
    host,
    method,
    path,
    headers: known.where.headers.slice(0, 1),
  });
  return verdict.may ? verdict.call : null;
};

void test("each is a place as a person's would be read, unchanged", () => {
  for (const known of KNOWN_KEYS) {
    deepStrictEqual(
      KeyPlace.readPlace(known.where),
      known.where,
      known.service,
    );
    ok(
      /^[A-Z][A-Z_]*$/.test(known.name) &&
        !known.name.startsWith("GITHUB_TOKEN"),
    );
  }
});

void test("a deploy, an install and a publish go through; making or listing keys doesn't", () => {
  const cf = "/client/v4/accounts/0a1b";
  const requests: readonly (readonly [
    string,
    string,
    string,
    string | null,
  ])[] = [
    ["api.cloudflare.com", "PUT", cf + "/workers/scripts/maps", "deploy"],
    [
      "api.cloudflare.com",
      "POST",
      cf + "/workers/scripts/maps/versions",
      "deploy",
    ],
    [
      "api.cloudflare.com",
      "POST",
      cf + "/pages/projects/maps/deployments",
      "deploy",
    ],
    ["api.cloudflare.com", "GET", cf + "/tokens", null],
    ["api.cloudflare.com", "POST", cf + "/tokens", null],
    ["api.cloudflare.com", "GET", "/client/v4/user/tokens", null],
    ["api.cloudflare.com", "POST", "/client/v4/user/tokens", null],
    ["api.cloudflare.com", "DELETE", cf + "/workers/scripts/maps", null],
    ["registry.npmjs.org", "GET", "/express", "install"],
    ["registry.npmjs.org", "GET", "/express/-/express-5.1.0.tgz", "install"],
    ["registry.npmjs.org", "GET", "/@scope/name/-/name-1.0.0.tgz", "install"],
    ["registry.npmjs.org", "PUT", "/@scope%2fname", "publish"],
    [
      "registry.npmjs.org",
      "PUT",
      "/-/package/@scope%2fname/dist-tags/latest",
      "publish",
    ],
    [
      "registry.npmjs.org",
      "POST",
      "/-/npm/v1/security/advisories/bulk",
      "check for known problems",
    ],
    ["registry.npmjs.org", "GET", "/-/npm/v1/tokens", null],
    ["registry.npmjs.org", "POST", "/-/npm/v1/tokens", null],
    ["registry.npmjs.org", "PUT", "/-/user/org.couchdb.user:ines", null],
    [
      "registry.npmjs.org",
      "POST",
      "/-/npm/v1/oidc/token/exchange/package/name",
      null,
    ],
    ["api.github.com", "POST", "/repos/ines/maps/issues", "work on issues"],
    ["github.com", "POST", "/ines/maps.git/git-receive-pack", "push"],
    ["api.github.com", "POST", "/repos/ines/maps/hooks", null],
    ["api.github.com", "POST", "/repos/ines/maps/keys", null],
    [
      "api.github.com",
      "POST",
      "/repos/ines/maps/actions/runners/registration-token",
      null,
    ],
    ["api.github.com", "POST", "/user/keys", null],
    ["crates.io", "PUT", "/api/v1/crates/new", "publish"],
    ["crates.io", "PUT", "/api/v1/me/tokens", null],
    ["upload.pypi.org", "POST", "/legacy/", "publish"],
    ["upload.pypi.org", "POST", "/legacy", null],
  ];
  for (const [host, method, path, call] of requests)
    strictEqual(may(host, method, path), call, method + " " + host + path);
});

void test("a shape has the prefix of a kind githost knows for that host, and nothing of any other key", () => {
  const rest = "Ab1".repeat(14);
  deepStrictEqual(keyShapeOf("cfut_" + rest, ["api.cloudflare.com"]), {
    prefix: "cfut_",
    length: 5 + rest.length,
    alphabet: "base62",
  });
  strictEqual(
    keyShapeOf("npm_" + "x-".repeat(20), ["registry.npmjs.org"]).alphabet,
    "base64url",
  );
  strictEqual(keyShapeOf("npm_ab", ["registry.npmjs.org"]).length, 24);
  strictEqual(
    keyShapeOf("npm_" + "x".repeat(9000), ["registry.npmjs.org"]).length,
    512,
  );
  const unknown = { prefix: "", length: 40, alphabet: "base62" };
  deepStrictEqual(keyShapeOf("cfut_" + rest, ["api.example.com"]), unknown);
  deepStrictEqual(keyShapeOf("0".repeat(37), ["api.cloudflare.com"]), unknown);
});
