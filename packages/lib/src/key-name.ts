// The name a saved key goes by: the variable its stand-in is set as in an agent's container (apps/engine
// agent-keys.ts). One rule for both ends: the keys object refuses a name as the key is saved, so the person
// hears it then, and the engine refuses it again as a container starts, in case a row was written otherwise.
//
// Whoever gives an agent a key chooses its name, and needn't be the agent's owner, and a stand-in's prefix can
// be any printable characters. So a name is refused when the variable means something to the container,
// githostd, a shell or a program's loader: set by a giver, it could break every command, send calls elsewhere,
// or run code in the agent's sessions (rev-authority, 2026-12-15).

/** A variable a program may read a key from: letters, digits and `_`, not starting with a digit. */
const SHAPE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Names refused whole, in any case. */
const TAKEN: ReadonlySet<string> = new Set([
  // What the container and githostd set, and every shell relies on.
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
  "CDPATH",
  "ENV",
  "BASH_ENV",
  "PROMPT_COMMAND",
  "SUDO_ASKPASS",
  // Where calls go.
  "NO_PROXY",
  // What a program loads at start.
  "NODE_OPTIONS",
  "NODE_PATH",
  "RUBYOPT",
  "RUBYLIB",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "JDK_JAVA_OPTIONS",
  // Which certificates programs trust (the engine sets them for its intercept).
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "PIP_CERT",
  "DENO_TLS_CA_STORE",
]);

/** Names refused by how they start or end, in any case. */
const TAKEN_PREFIX =
  /^(?:GITHOST|CLAUDE|ANTHROPIC|GIT_|XDG_|LC_|LD_|DYLD_|PYTHON|PERL5|PERLLIB|RUBY|BASH_FUNC_)/;
const TAKEN_SUFFIX = /_PROXY$/;

/** Why `name` can't be a saved key's name, or undefined when it can. */
function keyNameRefusal(name: string): string | undefined {
  if (!SHAPE.test(name))
    return "a key's name is letters, digits and _, not starting with a digit, at most 128";
  const upper = name.toUpperCase();
  if (TAKEN.has(upper) || TAKEN_PREFIX.test(upper) || TAKEN_SUFFIX.test(upper))
    return `${name} means something else to programs in the agent's container, so a key can't be named that`;
  return undefined;
}

const isKeyName = (name: string): boolean => keyNameRefusal(name) === undefined;

export { isKeyName, keyNameRefusal };
