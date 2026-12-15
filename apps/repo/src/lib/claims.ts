// Interim: the claims module of @githost/lib (program design/lib.md, "Claims v2"), written to its
// announced API so the Repo shell can be built and tested before the library lands. When it lands,
// this file goes and the imports name @githost/lib/claims; nothing else changes.
//
//   Authorization: Bearer v2.<b64url(JSON payload)>.<b64url(Ed25519 signature over "v2." + b64url(payload))>
//   payload = { v: 2, iss, kid, sub: Claims, aud: string[], exp, rid }
//
// Nothing here mints: verifying takes public keys only.
import { HttpError } from "./http-error.ts";

type IssuerName = "auth" | "repo" | "api" | "mcp" | "web" | "git" | "engine";

interface ClaimsToken {
  readonly id: string;
  readonly scopes: Readonly<Record<string, "read" | "write">>;
  readonly repos: readonly number[] | "all";
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
}

/**
 * An agent's grant (system-design.md, claims): the ceiling its owner set, shaped like a token's
 * limits. null on the principal means no grant. Interim until @githost/lib's lib-2 carries it.
 */
interface ClaimsGrant {
  readonly scopes: Readonly<Record<string, "read" | "write">>;
  readonly repos: readonly number[] | "all";
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  readonly expiresAt: number | null;
}

interface ClaimsPrincipal {
  readonly kind: "user" | "agent" | "connector";
  readonly id: number;
  readonly login: string;
  /** An agent's owner, else null. */
  readonly owner: number | null;
  /** An agent's chain of delegating agents, nearest first, at most 8. */
  readonly chain: readonly number[];
  readonly token: ClaimsToken | null;
  readonly grant: ClaimsGrant | null;
  /** An agent's grant version (every narrowing bumps it), grant or none; null for a person or a connector. */
  readonly grantVersion: number | null;
  readonly siteAdmin: boolean;
}

/** A CI job's claims: minted by repo (issuer repo, purpose job) for one repository's job. */
interface ClaimsJob {
  readonly kind: "job";
  readonly repoId: number;
  readonly run: number;
  readonly job: number;
  readonly attempt: number;
  readonly perms: Readonly<Record<string, "read" | "write" | "none">>;
}

interface ClaimsRunner {
  readonly kind: "runner";
  readonly runner: string;
  readonly owner: number;
  readonly queues: readonly string[];
}

interface ClaimsService {
  readonly kind: "service";
  readonly purpose: string;
  /** The principal acted for, or null for work done for no one. */
  readonly for: number | null;
}

type Claims = ClaimsPrincipal | ClaimsJob | ClaimsRunner | ClaimsService;

interface OpenedClaims {
  readonly iss: IssuerName;
  readonly claims: Claims;
}

/** Public keys by issuer and key id, from the PRINCIPAL_PUBLIC_KEYS and SERVICE_PUBLIC_KEYS vars. */
type IssuerKeys = ReadonlyMap<IssuerName, ReadonlyMap<string, CryptoKey>>;

const ISSUERS: readonly IssuerName[] = [
  "auth",
  "repo",
  "api",
  "mcp",
  "web",
  "git",
  "engine",
];

const keyCache = new Map<string, Promise<IssuerKeys>>();

const verifyKey = (jwk: unknown): Promise<CryptoKey> | undefined => {
  const x: unknown =
    typeof jwk === "object" && jwk !== null ? Reflect.get(jwk, "x") : undefined;
  return typeof x === "string"
    ? crypto.subtle.importKey(
        "jwk",
        { kty: "OKP", crv: "Ed25519", x },
        { name: "Ed25519" },
        false,
        ["verify"],
      )
    : undefined;
};

/** `{ kid: jwk }` to keys by kid. */
async function keysByKid(ring: unknown): Promise<Map<string, CryptoKey>> {
  const out = new Map<string, CryptoKey>();
  if (typeof ring !== "object" || ring === null) return out;
  for (const [kid, jwk] of Object.entries(ring)) {
    const key = verifyKey(jwk);
    if (key !== undefined) out.set(kid, await key);
  }
  return out;
}

/**
 * The verifier's keys (secrets.md): PRINCIPAL_PUBLIC_KEYS is auth's principal ring, `{ kid: jwk }`;
 * SERVICE_PUBLIC_KEYS is every issuer's service ring, `{ issuer: { kid: jwk } }`. Both of auth's
 * rings verify as `auth`: the claim's kind, checked below, says which it may state.
 */
function importIssuerKeys(
  principal: string,
  service: string,
): Promise<IssuerKeys> {
  const cacheKey = principal + "\n" + service;
  const cached = keyCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const made = (async () => {
    const out = new Map<IssuerName, Map<string, CryptoKey>>();
    const parse = (s: string): unknown => (s === "" ? {} : JSON.parse(s));
    const services = parse(service);
    for (const iss of ISSUERS) {
      const ring: unknown =
        typeof services === "object" && services !== null
          ? Reflect.get(services, iss)
          : undefined;
      out.set(iss, await keysByKid(ring));
    }
    const auth = out.get("auth") ?? new Map<string, CryptoKey>();
    for (const [kid, key] of await keysByKid(parse(principal)))
      auth.set(kid, key);
    out.set("auth", auth);
    return out;
  })();
  keyCache.set(cacheKey, made);
  return made;
}

function unb64url(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

const refuse = (type: string, message: string): never => {
  throw new HttpError({ status: 401, type, message });
};

const isIssuer = (v: unknown): v is IssuerName =>
  typeof v === "string" && (ISSUERS as readonly string[]).includes(v);

interface OpenClaimsOptions {
  readonly keys: IssuerKeys;
  /** This object's audience name (`r<repoId>`, `t<tenantId>`), or a Worker's name for its service scope. */
  readonly self: string;
  readonly now?: number | undefined;
}

/** Open a seal: version, signature under its issuer's key, audience and expiry. */
async function openClaims(
  token: string,
  opts: OpenClaimsOptions,
): Promise<OpenedClaims> {
  const parts = token.split(".");
  if (parts[0] !== "v2")
    return refuse("claims-version", "Unknown claims version");
  const [, payload, signature] = parts;
  if (payload === undefined || signature === undefined || parts.length !== 3)
    return refuse("claims-invalid", "Malformed claims");
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(unb64url(payload)));
  } catch {
    return refuse("claims-invalid", "Malformed claims");
  }
  if (typeof body !== "object" || body === null)
    return refuse("claims-invalid", "Malformed claims");
  const iss: unknown = Reflect.get(body, "iss");
  const kid: unknown = Reflect.get(body, "kid");
  if (!isIssuer(iss) || typeof kid !== "string")
    return refuse("claims-invalid", "Unknown issuer");
  const key = opts.keys.get(iss)?.get(kid);
  if (key === undefined) return refuse("claims-invalid", "Unknown key");
  const ok = await crypto.subtle.verify(
    { name: "Ed25519" },
    key,
    unb64url(signature),
    new TextEncoder().encode("v2." + payload),
  );
  if (!ok) return refuse("claims-invalid", "Bad signature");
  const exp: unknown = Reflect.get(body, "exp");
  if (typeof exp !== "number" || exp < (opts.now ?? Date.now()))
    return refuse("claims-expired", "Expired claims");
  const aud: unknown = Reflect.get(body, "aud");
  if (!Array.isArray(aud) || !aud.includes(opts.self))
    return refuse("claims-audience", "Claims not addressed here");
  const sub: unknown = Reflect.get(body, "sub");
  const kind: unknown =
    typeof sub === "object" && sub !== null ? Reflect.get(sub, "kind") : null;
  // Which issuer may state which kind: principals and runners are auth's, jobs repo's.
  const allowed =
    kind === "service" ||
    ((kind === "user" ||
      kind === "agent" ||
      kind === "connector" ||
      kind === "runner") &&
      iss === "auth") ||
    (kind === "job" && iss === "repo");
  if (!allowed) return refuse("claims-invalid", "Claim kind not from issuer");
  // The verifier trusts the issuer's shape for the rest: a signed payload is the issuer's statement.
  return { iss, claims: sub as Claims };
}

/**
 * The request's claims: undefined without Authorization (anonymous), 401 for a raw token or a seal
 * that fails any check.
 */
async function getAuthClaims(
  request: Request,
  opts: OpenClaimsOptions,
): Promise<OpenedClaims | undefined> {
  const header = request.headers.get("Authorization");
  if (header === null) return undefined;
  const m = /^Bearer (\S+)$/.exec(header);
  if (m === null || m[1] === undefined)
    return refuse("claims-invalid", "Malformed Authorization");
  return openClaims(m[1], opts);
}

interface ServiceAccept {
  readonly iss: readonly IssuerName[];
  readonly purpose: string;
}

/** A route that takes service claims names the issuers and purpose it accepts. */
function requireService(
  opened: OpenedClaims | undefined,
  accept: ServiceAccept,
): ClaimsService {
  if (
    opened === undefined ||
    opened.claims.kind !== "service" ||
    !accept.iss.includes(opened.iss) ||
    opened.claims.purpose !== accept.purpose
  )
    return refuse("unauthenticated", "This route takes other claims");
  return opened.claims;
}

export type {
  IssuerName,
  ClaimsToken,
  ClaimsGrant,
  ClaimsPrincipal,
  ClaimsJob,
  ClaimsRunner,
  ClaimsService,
  Claims,
  OpenedClaims,
  IssuerKeys,
  OpenClaimsOptions,
  ServiceAccept,
};
export { importIssuerKeys, openClaims, getAuthClaims, requireService };
