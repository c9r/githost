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
//   whose prefix it may write, and the pack prefixes the call names, which it may read (a fork
//   reads its network's packs). internal.ts lets it reach packs, search segments and imports
//   under those prefixes, and nothing else.
//
//   gee_<b64url(JSON claims)>.<b64url(HMAC-SHA256(k, "gee_" + b64url(claims)))>

import { b64url, unb64url } from "./auth/jobtoken";
import { internalSecret } from "./ci/dispatchtoken";
import type { Env } from "./env";

export const EGRESS_TOKEN_PREFIX = "gee_";
/** A call's token lasts this long: past any one call's work (a repack, an import). */
export const EGRESS_TOKEN_MS = 6 * 3600_000;
/** Readable prefixes in one token, at most; past it the token covers only the repository's own. */
export const MAX_EGRESS_PREFIXES = 256;
const MAX_TOKEN_LENGTH = 16_384;
const INBOUND_LABEL = "githost/engine/inbound/v1";
const EGRESS_LABEL = "githost/engine/egress/v1";
/** As apps/gateway/src/imageproxy.ts derives it, and crates/engine/src/markdown.rs used to. */
const PROXY_LABEL = "githost/image-proxy/v1";

export interface EgressClaims {
  v: 1;
  /** The repository's storage key: the only prefix the call may write. */
  w: string;
  /** The prefixes it may read: `w` and those of the packs the call names. */
  r: string[];
  /** Expiry, ms since the epoch. */
  exp: number;
}

const enc = new TextEncoder();

async function hmac(secret: string, label: string): Promise<Uint8Array> {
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
export function engineInbound(
  env: Pick<Env, "INTERNAL_SECRET">,
): Promise<string> {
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
export async function engineProxyKey(
  env: Pick<Env, "INTERNAL_SECRET">,
): Promise<string> {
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

/**
 * A token for one call about repository `repo` (its storage key), reading `packs` (keys) besides
 * its own; undefined without INTERNAL_SECRET or for a key that isn't one.
 */
export async function mintEgressToken(
  env: Pick<Env, "INTERNAL_SECRET">,
  repo: string,
  packs: readonly string[],
  now = Date.now(),
): Promise<string | undefined> {
  const secret = internalSecret(env);
  if (secret === undefined || !validPrefix(repo)) return undefined;
  const r = new Set([repo]);
  for (const k of packs) {
    const p = prefixOf(k);
    if (p !== undefined) r.add(p);
  }
  const claims: EgressClaims = {
    v: 1,
    w: repo,
    // Past the cap, only its own: a read it can't make fails, never one it shouldn't.
    r: r.size <= MAX_EGRESS_PREFIXES ? [...r] : [repo],
    exp: now + EGRESS_TOKEN_MS,
  };
  const body = EGRESS_TOKEN_PREFIX + b64url(enc.encode(JSON.stringify(claims)));
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", await egressKey(secret), enc.encode(body)),
  );
  return `${body}.${b64url(mac)}`;
}

export const isEgressToken = (s: string | null | undefined): s is string =>
  typeof s === "string" && s.startsWith(EGRESS_TOKEN_PREFIX);

/** The claims of a valid, unexpired egress token, else undefined. Pure: no calls. */
export async function verifyEgressToken(
  env: Pick<Env, "INTERNAL_SECRET">,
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
  const { v, w, r, exp } = c as Record<string, unknown>;
  if (
    v !== 1 ||
    typeof w !== "string" ||
    !Array.isArray(r) ||
    !r.every((x) => typeof x === "string") ||
    typeof exp !== "number" ||
    exp <= now
  )
    return undefined;
  return { v: 1, w, r: r as string[], exp };
}

/**
 * What a call to the engine may read, besides its own repository: the pack keys it names, in the
 * `x-githost-packs` header (`key,key,…`) or a JSON body's `packs` and `from` (forks/adopt.ts reads
 * its source's). Anything else names none, so the engine reads only its own.
 */
export function packsNamed(headers: Headers, body: unknown): string[] {
  const out: string[] = [];
  const h = headers.get("x-githost-packs");
  if (h !== null && h !== "")
    for (const k of h.split(",")) if (k !== "") out.push(k);
  if (typeof body === "string" && body.startsWith("{")) {
    let v: unknown;
    try {
      v = JSON.parse(body);
    } catch {
      return out;
    }
    if (typeof v === "object" && v !== null)
      for (const field of ["packs", "from"]) {
        const list = (v as Record<string, unknown>)[field];
        if (Array.isArray(list))
          for (const k of list) if (typeof k === "string") out.push(k);
      }
  }
  return out;
}
