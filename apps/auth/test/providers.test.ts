// A provider is on exactly when its client ID and secret are both set.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Providers from "../src/signin/providers.ts";

const pair = (prefix: string) => ({
  [prefix + "_CLIENT_ID"]: prefix.toLowerCase() + "-id",
  [prefix + "_CLIENT_SECRET"]: prefix.toLowerCase() + "-secret",
});

void describe("sign-in providers", () => {
  void it("an instance with OIDC only lists OIDC alone, and GitHub's paths are off", () => {
    const secrets = pair("OIDC");
    assert.deepEqual(Providers.enabled(secrets), ["oidc"]);
    assert.equal(Providers.providerOf(secrets, "github"), undefined);
    assert.equal(Providers.providerOf(secrets, "oidc")?.clientId, "oidc-id");
  });

  void it("githost.ai's own setup: GitHub and Google, no OIDC", () => {
    const secrets = { ...pair("GITHUB"), ...pair("GOOGLE") };
    assert.deepEqual(Providers.enabled(secrets), ["github", "google"]);
  });

  void it("half a pair, or an empty value, is off", () => {
    assert.deepEqual(Providers.enabled({ GITHUB_CLIENT_ID: "id" }), []);
    assert.deepEqual(
      Providers.enabled({ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: " " }),
      [],
    );
  });

  void it("a segment that isn't a provider is off", () => {
    const secrets = { ...pair("GITHUB") };
    for (const segment of ["", "callback", "GitHub", "constructor"])
      assert.equal(Providers.providerOf(secrets, segment), undefined, segment);
  });
});
