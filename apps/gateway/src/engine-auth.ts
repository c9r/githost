// The engine's credentials, so the engine never holds INTERNAL_SECRET (program project/platform
// issues/engine-holds-internal-secret.md, finding L12). The engine parses packs anyone can push;
// a flaw there must not hand over the key every /internal route, the runner's door and the image
// proxy derive from. Like the runner's (ci/dispatchtoken.ts), each is derived by HMAC with a label,
// so rotating INTERNAL_SECRET rotates them all, and they're checked with no call.
//
// - Inbound: what the gateway's calls to the engine carry (`x-githost-secret`), the engine's
//   GITHOST_ENGINE_SECRET. It opens the engine, and nothing in the gateway.
// - The image proxy's key (GITHOST_PROXY_KEY): the engine signs image URLs as it renders Markdown.
// - Egress: a token per call (`x-githost-egress`), which engineFetch (budget.ts) mints and the
//   engine's own calls back to /internal carry. It names the one repository the call is about,
//   whose prefix it may write, and a random id. Each other prefix the call may read (a fork reads
//   its ancestors' packs; a search reads the repositories on its page) gets a grant,
//   HMAC(k, "<id>|<prefix>"), which engineFetch hands the engine with the token
//   (`x-githost-egress-grants`). Each read back sends the token and the one grant for its key's
//   prefix (`x-githost-grant`). The token's size is fixed and each read checks one grant, so no cap
//   on how many prefixes a call reads is needed, and internal.ts checks it all with no call.
//   It reaches packs, search segments and imports under those prefixes, and nothing else.
//   (Program project/platform issues/egress-scope-by-network.md.)
//
//   gee_<b64url(JSON claims)>.<b64url(HMAC-SHA256(k, "gee_" + b64url(claims)))>
//   grant: b64url(first 16 bytes of HMAC-SHA256(k, "<id>|<prefix>"))

import { b64url, unb64url } from "./auth/b64url";

/** What these need of the gateway's env (not Env itself: budget.ts, which every app loads, imports this). */
type Secrets = { INTERNAL_SECRET?: string | undefined };

export const EGRESS_TOKEN_PREFIX = "gee_";
/** A call's token lasts this long: past any one call's work (a repack, an import). */
export const EGRESS_TOKEN_MS = 6 * 3600_000;
const MAX_TOKEN_LENGTH = 16_384;
const INBOUND_LABEL = "githost/engine/inbound/v1";
const EGRESS_LABEL = "githost/engine/egress/v1";
/** As apps/gateway/src/imageproxy.ts derives it, and crates/engine/src/markdown.rs used to. */
const PROXY_LABEL = "githost/image-proxy/v1";

export interface EgressClaims {
  v: 2;
  /** The repository's storage key: the only prefix the call may write, and one it may read. */
  w: string;
  /** This call's id: what its grants are bound to. */
  id: string;
  /** Expiry, ms since the epoch. */
  exp: number;
}

/** A call's credentials for the engine: the token, and a grant per other prefix it may read. */
export interface Egress {
  token: string;
  grants: Map<string, string>;
}

const enc = new TextEncoder();

/** INTERNAL_SECRET: unset and empty both mean none (as ci/dispatchtoken.ts reads it). Kept here so
 * budget.ts, which every app imports, doesn't load the gateway's env through it. */
const internalSecret = (env: Secrets) => {
  const s = env.INTERNAL_SECRET;
  return s === undefined || s === "" ? undefined : s;
};

async function hmac(
  secret: string,
  label: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(label)));
}

const inbound = new Map<string, Promise<string>>();
const egressKeys = new Map<string, Promise<CryptoKey>>();

/** The engine's GITHOST_ENGINE_SECRET: what the gateway's calls to it carry. "" without INTERNAL_SECRET (opens nothing). */
export function engineInbound(env: Secrets): Promise<string> {
  const secret = internalSecret(env);
  if (secret === undefined) return Promise.resolve("");
  let p = inbound.get(secret);
  if (p === undefined) {
    p = hmac(secret, INBOUND_LABEL).then(b64url);
    inbound.set(secret, p);
  }
  return p;
}

/** The engine's GITHOST_PROXY_KEY: the image proxy's key, as 64 hex digits. "" without INTERNAL_SECRET. */
export async function engineProxyKey(env: Secrets): Promise<string> {
  const secret = internalSecret(env);
  if (secret === undefined) return "";
  return [...(await hmac(secret, PROXY_LABEL))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function egressKey(secret: string): Promise<CryptoKey> {
  let p = egressKeys.get(secret);
  if (p === undefined) {
    p = hmac(secret, EGRESS_LABEL).then((raw) =>
      crypto.subtle.importKey(
        "raw",
        raw,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign", "verify"],
      ),
    );
    egressKeys.set(secret, p);
  }
  return p;
}

/** A storage prefix: one path segment, as pack, search and import keys begin. */
const validPrefix = (p: string) => /^[A-Za-z0-9._-]{1,200}$/.test(p);

/** The prefix of a pack key (`<prefix>/<name>`), or undefined. */
export const prefixOf = (key: string): string | undefined => {
  const p = key.split("/", 1)[0];
  return p !== undefined && p !== key && validPrefix(p) ? p : undefined;
};

const grantOf = async (key: CryptoKey, id: string, prefix: string) =>
  b64url(
    new Uint8Array(
      await crypto.subtle.sign("HMAC", key, enc.encode(`${id}|${prefix}`)),
    ).subarray(0, 16),
  );

/**
 * Credentials for one call about repository `repo` (its storage key), reading the prefixes
 * `reads` besides its own (readsNamed); undefined without INTERNAL_SECRET or for a key that isn't
 * one.
 */
export async function mintEgress(
  env: Secrets,
  repo: string,
  reads: readonly string[],
  now = Date.now(),
): Promise<Egress | undefined> {
  const secret = internalSecret(env);
  if (secret === undefined || !validPrefix(repo)) return undefined;
  const key = await egressKey(secret);
  const claims: EgressClaims = {
    v: 2,
    w: repo,
    id: b64url(crypto.getRandomValues(new Uint8Array(16))),
    exp: now + EGRESS_TOKEN_MS,
  };
  const body = EGRESS_TOKEN_PREFIX + b64url(enc.encode(JSON.stringify(claims)));
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, enc.encode(body)),
  );
  const grants = new Map<string, string>();
  for (const p of new Set(reads))
    if (validPrefix(p) && p !== repo)
      grants.set(p, await grantOf(key, claims.id, p));
  return { token: `${body}.${b64url(mac)}`, grants };
}

/** The grants as the engine receives them: `prefix:grant,…`. */
export const grantsHeader = (grants: Map<string, string>) =>
  [...grants].map(([p, g]) => `${p}:${g}`).join(",");

/** Whether `grant` lets the call `claims` came from read `prefix`. Pure: no calls. */
export async function verifyGrant(
  env: Secrets,
  claims: EgressClaims,
  prefix: string,
  grant: string,
): Promise<boolean> {
  const secret = internalSecret(env);
  if (secret === undefined || !validPrefix(prefix)) return false;
  const want = await grantOf(await egressKey(secret), claims.id, prefix);
  // Constant time in the grant's bytes.
  if (grant.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++)
    diff |= want.charCodeAt(i) ^ grant.charCodeAt(i);
  return diff === 0;
}

export const isEgressToken = (s: string | null | undefined): s is string =>
  typeof s === "string" && s.startsWith(EGRESS_TOKEN_PREFIX);

/** The claims of a valid, unexpired egress token, else undefined. Pure: no calls. */
export async function verifyEgressToken(
  env: Secrets,
  token: string,
  now = Date.now(),
): Promise<EgressClaims | undefined> {
  const secret = internalSecret(env);
  if (
    secret === undefined ||
    !isEgressToken(token) ||
    token.length > MAX_TOKEN_LENGTH
  )
    return undefined;
  const dot = token.lastIndexOf(".");
  if (dot < 0) return undefined;
  const body = token.slice(0, dot);
  const mac = unb64url(token.slice(dot + 1));
  const raw = unb64url(body.slice(EGRESS_TOKEN_PREFIX.length));
  if (mac === undefined || raw === undefined) return undefined;
  if (
    !(await crypto.subtle.verify(
      "HMAC",
      await egressKey(secret),
      mac,
      enc.encode(body),
    ))
  )
    return undefined;
  let c: unknown;
  try {
    c = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return undefined;
  }
  if (typeof c !== "object" || c === null) return undefined;
  const { v, w, id, exp } = c as Record<string, unknown>;
  if (
    v !== 2 ||
    typeof w !== "string" ||
    typeof id !== "string" ||
    typeof exp !== "number" ||
    exp <= now
  )
    return undefined;
  return { v: 2, w, id, exp };
}

/** A key's prefix, for pack keys (`<prefix>/…`) and search segments (`search/<prefix>/…`). */
const keyPrefix = (k: unknown): string | undefined =>
  typeof k === "string"
    ? prefixOf(k.startsWith("search/") ? k.slice("search/".length) : k)
    : undefined;

/**
 * The prefixes a call to the engine may read besides its own repository's: those of the pack keys
 * it names, in the `x-githost-packs` header (`key,key,…`) or a JSON body's `packs` and `from`
 * (forks/adopt.ts reads its source's), and of each of a body's `repos` (a search across
 * repositories: `{repo, packs, segments}`). Anything else names none, so the engine reads only its
 * own.
 */
export function readsNamed(headers: Headers, body: unknown): string[] {
  const out = new Set<string>();
  const add = (k: unknown) => {
    const p = keyPrefix(k);
    if (p !== undefined) out.add(p);
  };
  const h = headers.get("x-githost-packs");
  if (h !== null && h !== "") for (const k of h.split(",")) add(k);
  if (typeof body !== "string" || !body.startsWith("{")) return [...out];
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return [...out];
  }
  const list = (o: unknown, field: string): unknown[] => {
    if (typeof o !== "object" || o === null) return [];
    const l: unknown = Reflect.get(o, field);
    return Array.isArray(l) ? l : [];
  };
  for (const field of ["packs", "from"]) for (const k of list(v, field)) add(k);
  for (const r of list(v, "repos")) {
    if (typeof r !== "object" || r === null) continue;
    const repo: unknown = Reflect.get(r, "repo");
    if (typeof repo === "string" && validPrefix(repo)) out.add(repo);
    for (const field of ["packs", "segments"])
      for (const k of list(r, field)) add(k);
  }
  return [...out];
}
