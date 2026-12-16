// The names a key may not have. A key's name becomes a variable in the agent's container, so a name a
// program reads for something else would let whoever saved the key choose what the agent's programs load,
// run or send: LD_PRELOAD a library, NODE_OPTIONS a script, HTTPS_PROXY where every request goes,
// BASH_FUNC_… a shell function. Repo refuses them when a key is saved, and the engine again when it starts
// a container, from this one list (rev-authority, 2026-12-15).
//
// It's a start, and an incomplete one by nature: programs read variables nobody has listed. What it
// covers are the ways to make a program load code, change where it connects or whom it trusts, and
// githost's own. Names a service's own key goes by stay allowed: NPM_TOKEN, CARGO_REGISTRY_TOKEN,
// TWINE_PASSWORD, and a private registry's token where a program reads it under a prefix refused here
// (A_SERVICE_KEY). Compared in capitals, as names are saved.

/** Exactly these. */
const NOT_A_NAME: ReadonlySet<string> = new Set([
  // The shell and the system.
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TMPDIR",
  "TMPPREFIX",
  "TERM",
  "PWD",
  "OLDPWD",
  "IFS",
  "PS4",
  "PROMPT_COMMAND",
  "ENV",
  "BASH_ENV",
  "CDPATH",
  "HISTFILE",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "BROWSER",
  "SUDO_ASKPASS",
  "SSH_ASKPASS",
  "SSH_AUTH_SOCK",
  // What languages load before a program's own code.
  "NODE_OPTIONS",
  "NODE_PATH",
  "PERL5LIB",
  "PERL5OPT",
  "PERLLIB",
  "RUBYOPT",
  "RUBYLIB",
  "GEM_HOME",
  "GEM_PATH",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "JDK_JAVA_OPTIONS",
  "CLASSPATH",
  "GOFLAGS",
  "GOPROXY",
  "RUSTC_WRAPPER",
  "RUSTFLAGS",
  "CARGO_HOME",
  // Whom programs trust: the engine sets these so its intercept is trusted.
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "PIP_CERT",
  "DENO_TLS_CA_STORE",
  "DENO_CERT",
  // Where Docker connects, and what it trusts and reads its logins from.
  "DOCKER_HOST",
  "DOCKER_CONFIG",
  "DOCKER_CERT_PATH",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CONTEXT",
]);

/** Anything that starts so. */
const NOT_A_PREFIX: readonly string[] = [
  "GITHOST",
  "CLAUDE",
  "ANTHROPIC",
  "GIT_",
  "XDG_",
  "LC_",
  "LD_",
  "DYLD_",
  "BASH_FUNC_",
  "PYTHON",
  "NPM_CONFIG_",
  "YARN_",
  "PNPM_",
  "PIP_",
  "UV_",
  "CARGO_TARGET_",
  "CARGO_BUILD_",
  "CARGO_REGISTRIES_",
  "RUSTC",
];

/**
 * Where a service reads its own key, under a prefix refused above: allowed exactly, so a private registry's
 * token can be saved while what points the program elsewhere (`CARGO_REGISTRIES_<NAME>_INDEX`) can't.
 */
const A_SERVICE_KEY: readonly RegExp[] = [
  /^CARGO_REGISTRIES_[A-Z0-9_]+_TOKEN$/,
  /^UV_INDEX_[A-Z0-9_]+_PASSWORD$/,
  /^UV_PUBLISH_(?:TOKEN|PASSWORD)$/,
  /^YARN_NPM_AUTH_TOKEN$/,
];

/** Anything that ends so: where requests go. */
const NOT_A_SUFFIX: readonly string[] = ["_PROXY"];

/** Why a key may not be called `name`, in a line a person reads; null when it may. */
function refusedName(name: string): string | null {
  const upper = name.toUpperCase();
  if (A_SERVICE_KEY.some((allowed) => allowed.test(upper))) return null;
  if (NOT_A_NAME.has(upper))
    return upper + " is a variable programs use for something else";
  const prefix = NOT_A_PREFIX.find((p) => upper.startsWith(p));
  if (prefix !== undefined)
    return (
      "a key's name can't start with " +
      prefix +
      ", which programs use for something else"
    );
  const suffix = NOT_A_SUFFIX.find((s) => upper.endsWith(s));
  if (suffix !== undefined)
    return (
      "a key's name can't end with " +
      suffix +
      ", which says where programs send their requests"
    );
  return null;
}

export { A_SERVICE_KEY, NOT_A_NAME, NOT_A_PREFIX, NOT_A_SUFFIX, refusedName };
