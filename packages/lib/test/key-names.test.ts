import { test } from "node:test";
import { ok, strictEqual } from "node:assert/strict";
import { refusedName } from "../src/key-names.ts";
import { KNOWN_KEYS } from "../src/known-keys.ts";

void test("refuses what makes programs load, run or send elsewhere, in any case", () => {
  for (const name of [
    "LD_AUDIT",
    "ld_preload",
    "PYTHONPATH",
    "NODE_PATH",
    "NODE_OPTIONS",
    "HTTPS_PROXY",
    "all_proxy",
    "BASH_FUNC_ls%%",
    "GIT_SSH_COMMAND",
    "GITHOST_URL",
    "NPM_CONFIG_REGISTRY",
    "PATH",
    "SSL_CERT_FILE",
  ])
    ok(refusedName(name) !== null, name);
});

void test("allows a service's own key, and every name githost suggests", () => {
  for (const name of [
    "SITE_TOKEN",
    "NPM_TOKEN",
    "TWINE_PASSWORD",
    "PROXY_TOKEN",
    ...KNOWN_KEYS.map((k) => k.name),
  ])
    strictEqual(refusedName(name), null, name);
});
