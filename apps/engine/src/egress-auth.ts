// The Container's credentials (apps/gateway/src/engine-auth.ts, copied; program design/repo-packs.md,
// "Authority"). The Container parses packs anyone can push, so it holds no key that opens anything
// but itself: each is derived by HMAC with a label from the engine Worker's own SERVICE_KEYS ring,
// so rotating the ring rotates them all, and they're checked with no call.
//
// - Inbound (`x-githost-secret`), the Container's GITHOST_ENGINE_SECRET: what EngineDomain's calls
//   to it carry. It opens the Container, and nothing in the Worker.
// - The image proxy's key (GITHOST_PROXY_KEY), until the renderer emits unsigned markers.
// - Egress: a token per call (`x-githost-egress`), which EngineDomain mints once a pack grant has
//   verified, and which the Container's calls back to EngineEgress carry. It names the one
//   repository the call is about, whose prefix it may write, and a random id. Each other prefix the
//   grant may read (a fork reads its ancestors' packs; a search reads its page's repositories) gets
//   a grant, HMAC(k, "<id>|<prefix>"), which EngineDomain hands the Container with the token in the
//   JSON body (`egress_grants`). Each read back sends the token and the one grant for its key's
//   prefix (`x-githost-grant`). The token's size is fixed and each read checks one grant, so no
//   list rides a header, and EngineEgress checks it all with no call. A CI key (a job's log, a
//   run's logs ZIP) is opened one key at a time, never by prefix: a grant for the whole key,
//   HMAC(k, "<id>|<key>") (mintKeyGrants), sent back the same way.
//
//   gee_<b64url(JSON claims)>.<b64url(HMAC-SHA256(k, "gee_" + b64url(claims)))>
//   grant: b64url(first 16 bytes of HMAC-SHA256(k, "<id>|<prefix>"))
//
// The ring's first key mints; any key in it verifies, so a token minted before a rotation still
// opens until it expires.

import { b64url, unb64url } from "@githost/lib/bytes";

export const EGRESS_TOKEN_PREFIX = "gee_";
/** A call's token lasts this long: past any one call's work (a repack, an import). */
export const EGRESS_TOKEN_MS = 6 * 3600_000;
const MAX_TOKEN_LENGTH = 16_384;
const INBOUND_LABEL = "githost/engine/inbound/v1";
const EGRESS_LABEL = "githost/engine/egress/v1";
/** As apps/gateway/src/imageproxy.ts derives it. */
const PROXY_LABEL = "githost/image-proxy/v1";

/**
 * The secrets the Container's credentials derive from: each SERVICE_KEYS entry's `kid:d`, the
 * ring's order kept (the first mints). Read once per isolate by the caller (index.ts).
 */
export type EngineSecrets = readonly string[];

export interface EgressClaims {
  v: 3;
  /** The repository's storage key: the only prefix the call may write, and one it may read. */
  w: string;
  /**
   * Whether the call may write the repository's lasting objects (packs/, search/): a push, a job,
   * a merge. False for a read, which writes only the tmp/ objects it builds (an archive; a
   * fetch's pack is streamed, never stored).
   */
  p: boolean;
  /** This call's id: what its grants are bound to. */
  id: string;
  /** Expiry, ms since the epoch. */
  exp: number;
}

/** A call's credentials for the Container: the token, and a grant per other prefix it may read. */
export interface Egress {
  token: string;
  grants: Map<string, string>;
}

const enc = new TextEncoder();

/** A WebCrypto key as this runtime makes it (as lib's claims.ts names it: Node and workerd alike). */
type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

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

/**
 * `secrets` with the entry of `kid` first, as a Container started on that key derived its own from
 * it; the ring as it is when `kid` is undefined or no longer in it.
 */
export function secretsFrom(
  secrets: EngineSecrets,
  kid: string | undefined,
): EngineSecrets {
  if (kid === undefined) return secrets;
  const at = secrets.findIndex((s) => s.startsWith(kid + ":"));
  if (at <= 0) return secrets;
  const first = secrets[at];
  return first === undefined
    ? secrets
    : [first, ...secrets.filter((_, i) => i !== at)];
}

/** The kid a secret of EngineSecrets names (`kid:d`). */
export function kidOf(secret: string | undefined): string | undefined {
  if (secret === undefined) return undefined;
  const colon = secret.indexOf(":");
  return colon > 0 ? secret.slice(0, colon) : undefined;
}

/** Which key a running Container's secrets came from, read against the engine's ring now. */
export interface ContainerKey {
  /** The kid it started on: the one kept, else the ring's first. */
  readonly kid: string | undefined;
  /** Nothing was kept (a Container started before EngineDomain kept it): keep `kid`. */
  readonly keep: boolean;
  /** A rotation's switch has moved past it: restart it at its first idle moment. */
  readonly old: boolean;
  /** A retire has removed it: nothing can call the Container. */
  readonly retired: boolean;
}

/**
 * A running Container's key, from the kid kept for it (`kept`, anything else read as none). With
 * none kept, the Container started before EngineDomain kept one, on the ring's first: no rotation
 * switches before the release that keeps it is deployed.
 */
export function containerKey(
  kept: unknown,
  secrets: EngineSecrets,
): ContainerKey {
  const first = kidOf(secrets[0]);
  const kid = typeof kept === "string" ? kept : first;
  return {
    kid,
    keep: typeof kept !== "string" && kid !== undefined,
    old: kid !== undefined && kid !== first,
    retired: kid !== undefined && !secrets.some((s) => kidOf(s) === kid),
  };
}

/** The Container's GITHOST_ENGINE_SECRET: what EngineDomain's calls to it carry. */
export function engineInbound(secrets: EngineSecrets): Promise<string> {
  const secret = secrets[0];
  if (secret === undefined) return Promise.resolve("");
  let p = inbound.get(secret);
  if (p === undefined) {
    p = hmac(secret, INBOUND_LABEL).then(b64url);
    inbound.set(secret, p);
  }
  return p;
}

/** The Container's GITHOST_PROXY_KEY: the image proxy's key, as 64 hex digits. */
export async function engineProxyKey(secrets: EngineSecrets): Promise<string> {
  const secret = secrets[0];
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
export const validPrefix = (p: string): boolean =>
  /^[A-Za-z0-9._-]{1,200}$/.test(p);

/** The prefix of a pack key (`<prefix>/<name>`), or undefined. */
export const prefixOf = (key: string): string | undefined => {
  const p = key.split("/", 1)[0];
  return p !== undefined && p !== key && validPrefix(p) ? p : undefined;
};

const grantOf = async (
  key: CryptoKey,
  id: string,
  prefix: string,
): Promise<string> =>
  b64url(
    new Uint8Array(
      await crypto.subtle.sign("HMAC", key, enc.encode(`${id}|${prefix}`)),
    ).subarray(0, 16),
  );

/**
 * Credentials for one call about repository `repo` (its storage key), reading the prefixes
 * `reads` besides its own (a verified grant's `read`); undefined with no secret or for a key that
 * isn't one.
 */
export async function mintEgress(
  secrets: EngineSecrets,
  repo: string,
  reads: readonly string[],
  writes: boolean,
  now = Date.now(),
): Promise<Egress | undefined> {
  const secret = secrets[0];
  if (secret === undefined || !validPrefix(repo)) return undefined;
  const key = await egressKey(secret);
  const claims: EgressClaims = {
    v: 3,
    w: repo,
    p: writes,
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

/** Constant time in the strings' bytes. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Whether `grant` lets the call `claims` came from read `prefix`. Pure: no calls. */
export async function verifyGrant(
  secrets: EngineSecrets,
  claims: EgressClaims,
  prefix: string,
  grant: string,
): Promise<boolean> {
  if (!validPrefix(prefix)) return false;
  for (const secret of secrets)
    if (same(grant, await grantOf(await egressKey(secret), claims.id, prefix)))
      return true;
  return false;
}

/**
 * A grant per whole key, for the call `token` was minted for: what opens a CI key (a job's log, a
 * run's logs ZIP), which the egress opens one key at a time, never by prefix. HMAC(k,
 * "<id>|<key>"), as a prefix's grant; a key holds a slash and a prefix never does, so no key's
 * grant is a prefix's. Empty for a token that doesn't verify.
 */
export async function mintKeyGrants(
  secrets: EngineSecrets,
  token: string,
  keys: readonly string[],
  now = Date.now(),
): Promise<Map<string, string>> {
  const secret = secrets[0];
  const claims = await verifyEgressToken(secrets, token, now);
  const grants = new Map<string, string>();
  if (secret === undefined || claims === undefined) return grants;
  const key = await egressKey(secret);
  for (const k of new Set(keys))
    if (k.includes("/")) grants.set(k, await grantOf(key, claims.id, k));
  return grants;
}

/** Whether `grant` lets the call `claims` came from touch the one key `key`. Pure: no calls. */
export async function verifyKeyGrant(
  secrets: EngineSecrets,
  claims: EgressClaims,
  key: string,
  grant: string,
): Promise<boolean> {
  if (!key.includes("/") || grant === "") return false;
  for (const secret of secrets)
    if (same(grant, await grantOf(await egressKey(secret), claims.id, key)))
      return true;
  return false;
}

export const isEgressToken = (s: string | null | undefined): s is string =>
  typeof s === "string" && s.startsWith(EGRESS_TOKEN_PREFIX);

/** The claims of a valid, unexpired egress token, else undefined. Pure: no calls. */
export async function verifyEgressToken(
  secrets: EngineSecrets,
  token: string,
  now = Date.now(),
): Promise<EgressClaims | undefined> {
  if (!isEgressToken(token) || token.length > MAX_TOKEN_LENGTH)
    return undefined;
  const dot = token.lastIndexOf(".");
  if (dot < 0) return undefined;
  const body = token.slice(0, dot);
  const mac = unb64url(token.slice(dot + 1));
  const raw = unb64url(body.slice(EGRESS_TOKEN_PREFIX.length));
  if (mac === undefined || raw === undefined) return undefined;
  let verified = false;
  for (const secret of secrets)
    if (
      await crypto.subtle.verify(
        "HMAC",
        await egressKey(secret),
        mac,
        enc.encode(body),
      )
    ) {
      verified = true;
      break;
    }
  if (!verified) return undefined;
  let c: unknown;
  try {
    c = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return undefined;
  }
  if (typeof c !== "object" || c === null) return undefined;
  const v: unknown = Reflect.get(c, "v");
  const w: unknown = Reflect.get(c, "w");
  const p: unknown = Reflect.get(c, "p");
  const id: unknown = Reflect.get(c, "id");
  const exp: unknown = Reflect.get(c, "exp");
  if (
    v !== 3 ||
    typeof w !== "string" ||
    typeof p !== "boolean" ||
    typeof id !== "string" ||
    typeof exp !== "number" ||
    exp <= now
  )
    return undefined;
  return { v: 3, w, p, id, exp };
}
