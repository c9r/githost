// The services githost knows, for a person saving a key to one: the requests a key for it may go with, so
// they needn't look them up, and how such a key begins, so that its stand-in looks right to programs that
// check (program projects/keys/notebooks/where-a-key-lives.md). It's a start that a person may change, and
// nothing is judged by it later: a saved key keeps its own place (key-place.ts).
//
// What's in a list: what the service's usual program sends to do the one job named in `allows`, and
// nothing that makes a key or answers with a lasting one. Two of Cloudflare's calls do answer with a
// short-lived token that can only upload files: Pages' GET …/upload-token and Workers' POST
// …/assets-upload-session. wrangler deploys with them, so they reach the container. Cloudflare's and npm's were read from wrangler 4.173 and
// npm's own code; crates.io's, GitHub's and PyPI's from their documentation. (keys-store, 2026-12-15.)
import type * as KeyPlace from "./key-place.ts";

interface KnownKey {
  /** The service, as people call it. */
  readonly service: string;
  /** The variable its programs look for. */
  readonly name: string;
  /** What a key may do with these requests, after "only to". */
  readonly allows: string;
  /** In the form readPlace gives a place. */
  readonly where: KeyPlace.Place;
  /** How its keys begin, for those that say what they are. */
  readonly prefixes: readonly string[];
}

/** What a key looks like, for the stand-in made in its place. Never anything of the key but its length. */
interface KeyShape {
  /** What every key of its kind starts with; "" for a kind githost doesn't know. */
  readonly prefix: string;
  /** Of the whole, the prefix included. */
  readonly length: number;
  readonly alphabet: "base64url" | "base62" | "hex";
}

const calls = (
  name: string,
  method: KeyPlace.Method,
  base: string,
  paths: readonly string[],
): readonly KeyPlace.Call[] =>
  paths.map((path) => ({ name, method, path: base + path }));

const CF = "/client/v4";
const GH = "/repos/*/*";

const KNOWN_KEYS: readonly KnownKey[] = [
  {
    // The model login (secret-names.ts MODEL_LOGIN_NAMES), held back by default: what Claude Code and Anthropic's
    // SDKs send to make a model call, and nothing that makes or shows a key, a file or a batch (the engine's
    // agent-egress.ts CLAUDE_CALLS, the same three).
    service: "Anthropic",
    name: "ANTHROPIC_API_KEY",
    allows: "make model calls",
    where: {
      hosts: ["api.anthropic.com"],
      headers: [{ header: "x-api-key", how: "bare" }],
      calls: [
        { name: "make model calls", method: "POST", path: "/v1/messages" },
        {
          name: "make model calls",
          method: "POST",
          path: "/v1/messages/count_tokens",
        },
        { name: "list models", method: "GET", path: "/v1/models" },
        { name: "list models", method: "GET", path: "/v1/models/*" },
      ],
    },
    prefixes: ["sk-ant-api03-", "sk-ant-oat01-"],
  },
  {
    service: "Cloudflare",
    name: "CLOUDFLARE_API_TOKEN",
    allows: "deploy Workers and Pages",
    where: {
      hosts: ["api.cloudflare.com"],
      headers: [{ header: "authorization", how: "bearer" }],
      calls: [
        ...calls("look up the account", "GET", CF, [
          "/user",
          "/user/tokens/verify",
          "/memberships",
          "/accounts",
          "/accounts/*",
          "/zones",
          "/zones/*",
        ]),
        ...calls("read Workers and Pages", "GET", CF, [
          "/accounts/*/workers/**",
          "/accounts/*/pages/**",
          "/zones/*/workers/**",
        ]),
        ...calls("deploy", "PUT", CF, [
          "/accounts/*/workers/scripts/**",
          "/accounts/*/workers/domains/**",
          "/zones/*/workers/routes",
          "/zones/*/workers/routes/*",
        ]),
        ...calls("deploy", "POST", CF, [
          "/accounts/*/workers/scripts/**",
          "/accounts/*/workers/workers/**",
          "/accounts/*/pages/projects",
          "/accounts/*/pages/projects/*/deployments",
          "/zones/*/workers/routes",
        ]),
        ...calls("deploy", "PATCH", CF, [
          "/accounts/*/workers/scripts/**",
          "/accounts/*/workers/workers/**",
          "/accounts/*/pages/projects/*",
        ]),
      ],
    },
    prefixes: ["cfut_", "cfat_"],
  },
  {
    service: "npm",
    name: "NPM_TOKEN",
    allows: "install and publish packages",
    where: {
      hosts: ["registry.npmjs.org"],
      headers: [{ header: "authorization", how: "bearer" }],
      calls: [
        ...calls("install", "GET", "", [
          "/*",
          "/*/*",
          // A package's file, /name/-/name-1.0.0.tgz, and a scoped one's.
          "/*/-/*",
          "/*/*/-/*",
          "/-/package/*/dist-tags",
          "/-/package/*/*/dist-tags",
          "/-/package/*/visibility",
          "/-/package/*/*/visibility",
        ]),
        ...calls("check for known problems", "POST", "/-/npm/v1/security", [
          "/**",
        ]),
        // A scoped name's slash is escaped, which a service may read either way: both are named.
        ...calls("publish", "PUT", "", [
          "/*",
          "/*/*",
          "/-/package/*/dist-tags/*",
          "/-/package/*/*/dist-tags/*",
        ]),
      ],
    },
    prefixes: ["npm_"],
  },
  {
    service: "GitHub",
    // What gh reads. No key's name starts with GITHUB_, as no secret's does.
    name: "GH_TOKEN",
    allows:
      "read and push code, and work on issues, pull requests and releases",
    where: {
      hosts: ["api.github.com", "github.com"],
      headers: [
        { header: "authorization", how: "basic" },
        { header: "authorization", how: "bearer" },
      ],
      calls: [
        ...calls("read a repository", "GET", "", [
          "/user",
          GH,
          GH + "/**",
          "/*/*/info/refs",
        ]),
        ...calls("read a repository", "POST", "", ["/*/*/git-upload-pack"]),
        ...calls("push", "POST", "", [
          "/*/*/git-receive-pack",
          GH + "/git/**",
          GH + "/merges",
        ]),
        ...calls("push", "PATCH", "", [GH + "/git/**"]),
        ...calls("push", "PUT", "", [GH + "/contents/**"]),
        ...(["POST", "PATCH", "PUT"] as const).flatMap((method) => [
          ...calls("work on issues", method, GH, ["/issues", "/issues/**"]),
          ...calls("work on pull requests", method, GH, [
            "/pulls",
            "/pulls/**",
          ]),
          ...calls("release", method, GH, ["/releases", "/releases/**"]),
        ]),
      ],
    },
    prefixes: ["github_pat_", "ghp_"],
  },
  {
    service: "crates.io",
    name: "CARGO_REGISTRY_TOKEN",
    allows: "publish crates",
    where: {
      hosts: ["crates.io"],
      headers: [{ header: "authorization", how: "bare" }],
      calls: [
        ...calls("publish", "PUT", "/api/v1/crates", ["/new"]),
        ...calls("withdraw a version", "DELETE", "/api/v1/crates", [
          "/*/*/yank",
        ]),
        ...calls("withdraw a version", "PUT", "/api/v1/crates", [
          "/*/*/unyank",
        ]),
      ],
    },
    prefixes: ["cio"],
  },
  {
    service: "PyPI",
    name: "PYPI_API_TOKEN",
    allows: "publish packages",
    where: {
      hosts: ["upload.pypi.org"],
      headers: [{ header: "authorization", how: "basic" }],
      calls: calls("publish", "POST", "", ["/legacy/"]),
    },
    prefixes: ["pypi-"],
  },
];

/** What githost knows of a service at `host`, a host as readHost gives it. */
const knownKeyFor = (host: string): KnownKey | undefined =>
  KNOWN_KEYS.find((known) => known.where.hosts.includes(host));

/**
 * The service whose keys begin as `value` does, by its longest matching prefix; undefined for none. A guess
 * from the value alone, so it only ever warns: a key of an unknown service can share a known one's prefix.
 */
function knownKeyByValue(value: string): KnownKey | undefined {
  let found: { known: KnownKey; length: number } | undefined;
  for (const known of KNOWN_KEYS)
    for (const prefix of known.prefixes)
      if (value.startsWith(prefix) && prefix.length > (found?.length ?? 0))
        found = { known, length: prefix.length };
  return found?.known;
}

/** A key githost knows nothing of: its stand-in says nothing about it, its length included. */
const UNKNOWN_SHAPE: KeyShape = { prefix: "", length: 40, alphabet: "base62" };
/** Characters after the prefix, fewest and most, that a stand-in can have (the engine's stand-in.ts). */
const MIN_REST = 20;
const MAX_LENGTH = 512;

/** What a key saved for `hosts` looks like: read once, as it's saved, since nothing here can open it again. */
function keyShapeOf(value: string, hosts: readonly string[]): KeyShape {
  const prefix = hosts
    .flatMap((host) => knownKeyFor(host)?.prefixes ?? [])
    .find((p) => value.startsWith(p));
  if (prefix === undefined) return UNKNOWN_SHAPE;
  const rest = value.slice(prefix.length);
  return {
    prefix,
    length: Math.min(
      MAX_LENGTH,
      prefix.length + Math.max(MIN_REST, rest.length),
    ),
    alphabet: /^[0-9a-f]+$/.test(rest)
      ? "hex"
      : /^[A-Za-z0-9]+$/.test(rest)
        ? "base62"
        : "base64url",
  };
}

export type { KeyShape as Shape, KnownKey };
export { KNOWN_KEYS, UNKNOWN_SHAPE, keyShapeOf, knownKeyByValue, knownKeyFor };
