// The one name rule for secrets (src/secret-names.ts): GitHub's at every level and app, what a machine reads for
// something else refused for Codespaces only, and the subscription rule said once.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  LOGIN_NAME,
  MODEL_LOGIN_NAMES,
  nameAt,
  refusedInMachine,
  secretName,
} from "../src/secret-names.ts";

void describe("secretName", () => {
  void it("upper-cases a name GitHub takes", () => {
    assert.deepEqual(secretName("npm_token"), { name: "NPM_TOKEN" });
    assert.deepEqual(secretName("_A1"), { name: "_A1" });
    assert.deepEqual(secretName("x".repeat(255)), { name: "X".repeat(255) });
  });

  void it("refuses what GitHub refuses, naming what it is", () => {
    for (const bad of [
      "",
      "1ABC",
      "A-B",
      "A B",
      "x".repeat(256),
      "github_x",
      7,
    ])
      assert.ok("refused" in secretName(bad), String(bad));
    const v = secretName("GITHUB_X", "variable");
    assert.ok("refused" in v && v.refused.startsWith("variable "));
  });
});

void describe("refusedInMachine", () => {
  void it("refuses githost's own and what programs read for something else", () => {
    for (const name of [
      "GITHOST_API",
      "GITHOSTD_DOOR_KEY",
      "CLAUDE_ENV_FILE",
      "LD_PRELOAD",
      "NODE_OPTIONS",
      "HTTPS_PROXY",
      "ANTHROPIC_BASE_URL",
      "CLAUDE_CONFIG_DIR",
    ])
      assert.notEqual(refusedInMachine(name), null, name);
  });

  void it("lets the standard Claude names and a service's own key through", () => {
    for (const name of [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLOUDFLARE_API_TOKEN",
      "NPM_TOKEN",
      "CARGO_REGISTRIES_MINE_TOKEN",
    ])
      assert.equal(refusedInMachine(name), null, name);
  });
});

void describe("nameAt", () => {
  void it("takes GitHub's rule alone for an Actions secret, whatever programs read", () => {
    assert.deepEqual(nameAt("LD_PRELOAD", "actions", "repository"), {
      siteAdmin: false,
    });
    assert.ok("refused" in nameAt("LD_PRELOAD", "codespaces", "repository"));
  });

  void it("keeps a subscriber's credentials only at an account, from a site administrator", () => {
    for (const level of ["user", "organization"] as const)
      assert.deepEqual(nameAt("CLAUDE_CODE_OAUTH_TOKEN", "codespaces", level), {
        siteAdmin: true,
      });
    assert.ok(
      "refused" in
        nameAt("CLAUDE_CODE_OAUTH_TOKEN", "codespaces", "repository"),
    );
    assert.ok(
      "refused" in nameAt("CLAUDE_CODE_OAUTH_TOKEN", "actions", "repository"),
    );
    assert.deepEqual(nameAt(LOGIN_NAME, "codespaces", "user"), {
      siteAdmin: true,
    });
    assert.ok("refused" in nameAt(LOGIN_NAME, "codespaces", "organization"));
  });

  void it("asks nothing more of an API key, the model login's other name", () => {
    assert.ok(MODEL_LOGIN_NAMES.has("ANTHROPIC_API_KEY"));
    for (const level of ["user", "organization", "repository"] as const)
      assert.deepEqual(nameAt("ANTHROPIC_API_KEY", "codespaces", level), {
        siteAdmin: false,
      });
  });
});
