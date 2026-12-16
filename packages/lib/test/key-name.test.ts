// A saved key's name (key-name.ts): the variable its stand-in becomes in an agent's container.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isKeyName, keyNameRefusal } from "../src/key-name.ts";
import { KNOWN_KEYS } from "../src/known-keys.ts";

void describe("key names", () => {
  void it("takes every name githost suggests, and ordinary ones", () => {
    for (const { name } of KNOWN_KEYS) assert.ok(isKeyName(name), name);
    for (const name of [
      "GH_TOKEN",
      "DEPLOY_KEY",
      "my_token",
      "_X",
      "SENTRY_AUTH_TOKEN",
    ])
      assert.ok(isKeyName(name), name);
  });

  void it("refuses what changes what programs load, where they send, or what the container needs", () => {
    for (const name of [
      "PATH",
      "path",
      "HOME",
      "LD_PRELOAD",
      "LD_AUDIT",
      "ld_library_path",
      "DYLD_INSERT_LIBRARIES",
      "HTTP_PROXY",
      "https_proxy",
      "ALL_PROXY",
      "NO_PROXY",
      "no_proxy",
      "PYTHONSTARTUP",
      "PYTHONPATH",
      "PERL5OPT",
      "PERL5LIB",
      "RUBYOPT",
      "NODE_PATH",
      "NODE_OPTIONS",
      "PROMPT_COMMAND",
      "BASH_FUNC_ls%%",
      "BASH_FUNC_x",
      "BASH_ENV",
      "GITHOST_URL",
      "GITHOSTD_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "GIT_SSH_COMMAND",
      "NODE_EXTRA_CA_CERTS",
      "SSL_CERT_FILE",
      "JAVA_TOOL_OPTIONS",
      "",
      "1TOKEN",
      "NOT A NAME",
      "A=B",
      "X".repeat(129),
    ])
      assert.ok(keyNameRefusal(name) !== undefined, name);
  });

  void it("says why in words, naming the name", () => {
    assert.match(
      keyNameRefusal("LD_AUDIT") ?? "",
      /^LD_AUDIT means something else/,
    );
    assert.match(keyNameRefusal("1X") ?? "", /letters, digits and _/);
  });
});
