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
// (each prefix's `except`). Compared in capitals, as names are saved.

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
  "ZDOTDIR",
  "INPUTRC",
  "SHELLOPTS",
  "BASHOPTS",
  "PS0",
  "PS1",
  "PS2",
  "PS3",
  "LESSOPEN",
  "LESSCLOSE",
  // What the C library loads.
  "GCONV_PATH",
  "GLIBC_TUNABLES",
  "LOCPATH",
  "NLSPATH",
  // What languages load before a program's own code.
  "NODE_OPTIONS",
  "NODE_PATH",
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
  "LUA_INIT",
  "LUA_PATH",
  "LUA_CPATH",
  "PHPRC",
  "PHP_INI_SCAN_DIR",
  "DOTNET_STARTUP_HOOKS",
  "MAVEN_OPTS",
  "GRADLE_OPTS",
  "SBT_OPTS",
  "ANT_OPTS",
  "BUNDLE_GEMFILE",
  "NODE_REPL_EXTERNAL_MODULE",
  // Whom programs trust: the engine sets these so its intercept is trusted.
  "NODE_EXTRA_CA_CERTS",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "PIP_CERT",
  "DENO_TLS_CA_STORE",
  "DENO_CERT",
  "AWS_CA_BUNDLE",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  // Where programs connect, and the files that say so.
  "CURL_HOME",
  "WGETRC",
  "HOSTALIASES",
  "RESOLV_HOST_CONF",
  "KUBECONFIG",
]);

/**
 * Anything that starts so, but for the names beside it where a program reads its own key: allowed exactly,
 * so a private registry's token can be saved while what points the program elsewhere
 * (`CARGO_REGISTRIES_<NAME>_INDEX`) can't. Never by a suffix alone, or GITHOST_TOKEN would pass.
 */
interface RefusedPrefix {
  readonly prefix: string;
  readonly except?: readonly RegExp[];
}

const NOT_A_PREFIX: readonly RefusedPrefix[] = [
  // githost's own, and what loads code into every program: no exceptions.
  { prefix: "GITHOST" },
  { prefix: "CLAUDE" },
  { prefix: "ANTHROPIC" },
  { prefix: "LD_" },
  { prefix: "DYLD_" },
  { prefix: "BASH_FUNC_" },
  { prefix: "GIT_" },
  { prefix: "XDG_" },
  { prefix: "LC_" },
  { prefix: "SSL_" },
  { prefix: "OPENSSL_" },
  { prefix: "PERL" },
  { prefix: "PYTHON" },
  { prefix: "RUBY" },
  { prefix: "CORECLR_" },
  { prefix: "COR_" },
  { prefix: "RUSTC" },
  { prefix: "CARGO_TARGET_" },
  { prefix: "CARGO_BUILD_" },
  // An index URL with credentials in it is also where pip connects.
  { prefix: "PIP_" },
  { prefix: "NPM_CONFIG_" },
  { prefix: "PNPM_" },
  {
    prefix: "CARGO_REGISTRIES_",
    except: [/^CARGO_REGISTRIES_[A-Z0-9_]+_TOKEN$/],
  },
  {
    prefix: "UV_",
    except: [
      /^UV_INDEX_[A-Z0-9_]+_(?:USERNAME|PASSWORD)$/,
      /^UV_PUBLISH_(?:USERNAME|PASSWORD|TOKEN)$/,
    ],
  },
  { prefix: "YARN_", except: [/^YARN_NPM_AUTH_TOKEN$/] },
  {
    prefix: "DOCKER_",
    except: [/^DOCKER_(?:USERNAME|PASSWORD|TOKEN)$/],
  },
];

/** Anything that ends so: where requests go. */
const NOT_A_SUFFIX: readonly string[] = ["_PROXY"];

/** Why a key may not be called `name`, in a line a person reads; null when it may. */
function refusedName(name: string): string | null {
  const upper = name.toUpperCase();
  if (NOT_A_NAME.has(upper))
    return upper + " is a variable programs use for something else";
  const prefix = NOT_A_PREFIX.find(
    (p) =>
      upper.startsWith(p.prefix) &&
      !(p.except ?? []).some((allowed) => allowed.test(upper)),
  )?.prefix;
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

export type { RefusedPrefix };
export { NOT_A_NAME, NOT_A_PREFIX, NOT_A_SUFFIX, refusedName };
