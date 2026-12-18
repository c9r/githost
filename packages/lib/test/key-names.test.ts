import { test } from "node:test";
import { ok, strictEqual } from "node:assert/strict";
import { refusedName } from "../src/key-names.ts";
import { KNOWN_KEYS } from "../src/known-keys.ts";
import { STANDARD_NAMES } from "../src/secret-names.ts";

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
    "CARGO_REGISTRIES_ACME_INDEX",
    "UV_INDEX_ACME_URL",
    "YARN_NPM_REGISTRY_SERVER",
    "DOCKER_HOST",
    "DOCKER_CONFIG",
    "GITHOST_TOKEN",
    "LD_TOKEN",
    "PIP_INDEX_URL",
    "UV_INDEX_URL",
    "YARN_NPM_REGISTRY_SERVER",
    "GCONV_PATH",
    "OPENSSL_CONF",
    "PERL5DB",
    "RUBY_GC_HEAP_INIT_SLOTS",
    "SSL_CERT_DIR",
    "COR_PROFILER",
    "PS1",
    "KUBECONFIG",
    "NODE_TLS_REJECT_UNAUTHORIZED",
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
    "CARGO_REGISTRIES_ACME_TOKEN",
    "UV_INDEX_ACME_PASSWORD",
    "UV_PUBLISH_TOKEN",
    "UV_INDEX_ACME_USERNAME",
    "DOCKER_USERNAME",
    "YARN_NPM_AUTH_TOKEN",
    "DOCKER_PASSWORD",
    // A known service's own variable, but the model login's: a saved key never took that name, and a
    // Codespaces secret takes it through secret-names.ts's standard names.
    ...KNOWN_KEYS.map((k) => k.name).filter((n) => !STANDARD_NAMES.has(n)),
  ])
    strictEqual(refusedName(name), null, name);
});
