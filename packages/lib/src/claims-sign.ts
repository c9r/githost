// Signing claims (claims.ts): the one copy of the signing code, for every Worker that signs. A
// subpath of its own, so each Worker's lint confines importing it to its sender modules. Which
// issuer a Worker signs as is fixed by the key it holds: the verifier checks the signature against
// the key the kind's ring and the payload's `iss` and `kid` name, so a Worker that sets another
// issuer's name signs a seal no one opens.
//
// A Worker's keys are rings (design/secrets.md): its SERVICE_KEYS secret, and auth's
// PRINCIPAL_KEYS too, each `[{kid, privateJwk}]` with privateJwk `{kty: "OKP", crv: "Ed25519", d,
// x}`; the first entry signs, and the rest are there to be listed until a rotation drops them. The
// issuer is the Worker's own role, which it passes: a ring names no issuer. Cloudflare's Web Crypto
// imports Ed25519 private keys as JWK or PKCS8, not raw
// (developers.cloudflare.com/workers/runtime-apis/web-crypto).
import { utf8Length } from "./bytes.ts";
import {
  CLAIMS_KID,
  CLAIMS_PURPOSE,
  formatSeal,
  type IssuerName,
  isIssuerName,
  isSeal,
  type Key,
  lifetimeOf,
  MAX_CLAIMS_CHAIN,
  MAX_CLAIMS_NAME,
  MAX_CLAIMS_QUEUES,
  MAX_LOGIN,
  MAX_PACKS_KEY_BYTES,
  MAX_PRINCIPAL_SEAL_BYTES,
  MAX_SEAL_AUD,
  MAX_SEAL_BYTES,
  MAX_TOKEN_PATH_BYTES,
  MAX_TOKEN_PATHS,
  MAX_TOKEN_REF_BYTES,
  MAX_TOKEN_REFS,
  MAX_TOKEN_REPOS,
  mayState,
  PACKS_AUD,
  PACKS_DIGEST,
  PACKS_PURPOSES,
  type Packs,
  type Principal,
  type Ring,
  SEAL_VERSION,
  type ServiceSub,
  sealSigningInput,
  type Sub,
  type Token,
  TOKEN_SCOPES,
} from "./claims.ts";
import { HttpError } from "./http-error.ts";

/** A Worker's signing key, imported: the issuer it signs as, from which ring, the key's id and the key. */
interface ClaimsSigningKey {
  readonly iss: IssuerName;
  readonly ring: Ring;
  readonly kid: string;
  readonly key: Key;
}

/** Which ring a secret holds, and whose: what importSigningKey checks it against. */
interface ClaimsRingOf {
  /** The Worker's own role. */
  readonly iss: IssuerName;
  /** `principal` for auth's PRINCIPAL_KEYS; `service` for every Worker's SERVICE_KEYS. */
  readonly ring: Ring;
}

/** What a seal is signed from: what it says, where it goes, until when, and which request. */
interface ClaimsSignParams {
  readonly sub: Sub;
  /** The Workers it may be presented at, by role; 1 to MAX_SEAL_AUD, each once. */
  readonly aud: readonly IssuerName[];
  /** Expiry, ms since the epoch: at most the kind's lifetime from now (claims.ts KIND_KEYS). */
  readonly exp: number;
  /** The signing request's (or alarm turn's) id, for logs. */
  readonly rid: string;
}

/** One entry of a private ring, read: its kid and its private JWK's two halves. */
interface ClaimsPrivateEntry {
  readonly kid: string;
  readonly d: string;
  readonly x: string;
}

/** A signing the caller got wrong: a bug in the signing Worker, so a 500 that names it in the log. */
function badClaims(message: string): HttpError {
  return new HttpError({ status: 500, type: "bad-claims", message });
}

/** A key that can't be read: every signing fails closed with a 500 that names it. */
function badKey(message: string): HttpError {
  return new HttpError({ status: 500, type: "claims-config", message });
}

/**
 * Whether `text` has a character creation refuses: a control character (DEL included) or half a
 * surrogate pair. JSON writes all but DEL as a 6-byte escape, past what MAX_SEAL_BYTES allows per
 * byte; DEL is refused with them so a seal never names what creation wouldn't make.
 */
function hasLongEscape(text: string): boolean {
  if (/\p{Cs}/u.test(text)) return true;
  for (let i = 0; i < text.length; i++)
    if (text.charCodeAt(i) < 0x20 || text.charCodeAt(i) === 0x7f) return true;
  return false;
}

/** Whether the name `text` is within what MAX_SEAL_BYTES assumes of it: at most `max` UTF-16 units, no long escape. */
function withinBound(text: string, max: number): boolean {
  return text.length <= max && !hasLongEscape(text);
}

/**
 * Whether a token's ref or path `text` is within what MAX_SEAL_BYTES assumes of it: at most `max`
 * UTF-8 bytes, counted as creation counts them, and no long escape. A row stored before creation
 * counted bytes may hold a longer one; it is refused here, never cut, so its seal never names a
 * wider token or outgrows the bound.
 */
function withinByteBound(text: string, max: number): boolean {
  return utf8Length(text) <= max && !hasLongEscape(text);
}

/** Why `token` is over its caps (claims.ts MAX_TOKEN_*, TOKEN_SCOPES), or undefined. */
function tokenOverCaps(token: Token): string | undefined {
  if (!withinBound(token.id, MAX_CLAIMS_NAME))
    return "a token's id is over " + String(MAX_CLAIMS_NAME) + " characters";
  for (const name of Object.keys(token.scopes))
    if (!TOKEN_SCOPES.includes(name))
      return "a token's scope " + JSON.stringify(name) + " isn't a permission";
  if (token.repos !== "all" && token.repos.length > MAX_TOKEN_REPOS)
    return "a token names at most " + String(MAX_TOKEN_REPOS) + " repositories";
  if (token.refs !== null && token.refs.length > MAX_TOKEN_REFS)
    return "a token names at most " + String(MAX_TOKEN_REFS) + " ref patterns";
  if (token.paths !== null && token.paths.length > MAX_TOKEN_PATHS)
    return "a token names at most " + String(MAX_TOKEN_PATHS) + " paths";
  if (
    token.refs !== null &&
    token.refs.some((ref) => !withinByteBound(ref, MAX_TOKEN_REF_BYTES))
  )
    return (
      "a token's ref patterns are " +
      String(MAX_TOKEN_REF_BYTES) +
      " bytes of UTF-8 text at most"
    );
  if (
    token.paths !== null &&
    token.paths.some((path) => !withinByteBound(path, MAX_TOKEN_PATH_BYTES))
  )
    return (
      "a token's paths are " +
      String(MAX_TOKEN_PATH_BYTES) +
      " bytes of UTF-8 text at most"
    );
  return undefined;
}

/** Why `principal` can't be sealed, or undefined. */
function principalRefusal(principal: Principal): string | undefined {
  if (!withinBound(principal.login, MAX_LOGIN))
    return "a seal's login is over " + String(MAX_LOGIN) + " characters";
  if (
    principal.session !== null &&
    !withinBound(principal.session, MAX_CLAIMS_NAME)
  )
    return (
      "a seal's session is over " + String(MAX_CLAIMS_NAME) + " characters"
    );
  const named =
    principal.credential.kind === "token"
      ? principal.credential.id
      : principal.credential.kind === "connector"
        ? principal.credential.app
        : principal.credential.kind === "instance-restore"
          ? principal.credential.restore
          : "";
  if (!withinBound(named, MAX_CLAIMS_NAME))
    return (
      "a seal's credential is over " + String(MAX_CLAIMS_NAME) + " characters"
    );
  if (
    principal.credential.kind === "token" &&
    principal.credential.via !== undefined &&
    !withinBound(principal.credential.via, MAX_CLAIMS_NAME)
  )
    return (
      "a seal's token name is over " + String(MAX_CLAIMS_NAME) + " characters"
    );
  // The verifier refuses any other pairing, so a sender that forgot the version learns it here.
  if (principal.kind === "agent") {
    if (
      principal.grantVersion === null ||
      !Number.isSafeInteger(principal.grantVersion) ||
      principal.grantVersion < 0
    )
      return "an agent's seal carries its grant version, 0 or more";
  } else if (principal.grantVersion !== null)
    return "only an agent's seal carries a grant version";
  if ((principal.kind === "agent") !== (principal.owner !== null))
    return "an agent's seal names its owner, and no one else's does";
  if (principal.chain.length > MAX_CLAIMS_CHAIN)
    return "a seal's chain names at most " + String(MAX_CLAIMS_CHAIN);
  return principal.token === null ? undefined : tokenOverCaps(principal.token);
}

/** Why a pack grant can't be signed, or undefined. */
function packsRefusal(packs: Packs): string | undefined {
  if (!PACKS_PURPOSES.includes(packs.purpose))
    return "a pack grant's purpose is one of " + PACKS_PURPOSES.join(", ");
  if (
    packs.repo === "" ||
    !withinByteBound(packs.repo, MAX_PACKS_KEY_BYTES) ||
    (packs.write !== null &&
      (packs.write === "" ||
        !withinByteBound(packs.write, MAX_PACKS_KEY_BYTES)))
  )
    return (
      "a pack grant's repo and write are 1 to " +
      String(MAX_PACKS_KEY_BYTES) +
      " bytes of UTF-8 text"
    );
  if (!PACKS_DIGEST.test(packs.digest))
    return "a pack grant's digest is the b64url of a SHA-256";
  return undefined;
}

/** Why a service claim can't be signed, or undefined: exactly one of on, anonymous and for. */
function serviceRefusal(service: ServiceSub): string | undefined {
  if (!CLAIMS_PURPOSE.test(service.purpose))
    return "a service claim's purpose isn't a name: " + service.purpose;
  const acting = ["on", "anonymous", "for"].filter((key) => key in service);
  if (acting.length !== 1)
    return "a service claim acts on a seal, anonymous or for an id: exactly one";
  if ("on" in service)
    return isSeal(service.on) && service.on.length <= MAX_PRINCIPAL_SEAL_BYTES
      ? undefined
      : "a service claim's on is a principal's, a runner's or a job's seal";
  if ("for" in service)
    return Number.isSafeInteger(service.for) && service.for > 0
      ? undefined
      : "a service claim's for is an account id";
  return undefined;
}

/** Why `sub` can't be sealed, or undefined. */
function subRefusal(sub: Sub): string | undefined {
  switch (sub.kind) {
    case "user":
    case "agent":
    case "connector":
      return principalRefusal(sub);
    case "runner":
      return sub.queues.length > MAX_CLAIMS_QUEUES
        ? "a seal's queues are at most " + String(MAX_CLAIMS_QUEUES)
        : undefined;
    case "job":
    case "report":
      return undefined;
    case "packs":
      return packsRefusal(sub);
    case "service":
      return serviceRefusal(sub);
  }
}

/** Why `params` can't be signed with `key` at `now`, or undefined. */
function signRefusal(
  key: ClaimsSigningKey,
  params: ClaimsSignParams,
  now: number,
): string | undefined {
  const { sub, aud, exp, rid } = params;
  if (!mayState(key.iss, key.ring, sub.kind))
    return (
      key.iss + "'s " + key.ring + " ring may not state " + sub.kind + " claims"
    );
  if (
    aud.length === 0 ||
    aud.length > MAX_SEAL_AUD ||
    !aud.every((name) => isIssuerName(name)) ||
    new Set(aud).size !== aud.length
  )
    return (
      "a seal's aud names 1 to " + String(MAX_SEAL_AUD) + " Workers once each"
    );
  if (sub.kind === "packs" && aud.join() !== PACKS_AUD.join())
    return "a pack grant's aud is the engine alone";
  if (!withinBound(rid, MAX_CLAIMS_NAME))
    return "a seal's rid is over " + String(MAX_CLAIMS_NAME) + " characters";
  if (!Number.isSafeInteger(exp) || exp - lifetimeOf(sub.kind) > now)
    return "a seal's exp is past its kind's lifetime";
  return subRefusal(sub);
}

/**
 * The most a seal of `sub` may be: what may ride in a service claim's `on` (a principal, a runner, a
 * job) fits inside one, and a header holds that.
 */
function boundOf(sub: Sub): number {
  switch (sub.kind) {
    case "user":
    case "agent":
    case "connector":
    case "runner":
    case "job":
    case "report":
      return MAX_PRINCIPAL_SEAL_BYTES;
    case "packs":
      // A grant rides in a body: its route's body cap bounds it, and its caps keep it small.
      return Number.POSITIVE_INFINITY;
    case "service":
      return MAX_SEAL_BYTES;
  }
}

/**
 * The seal of `params`, signed with `key` as `key.iss`. Refused (HttpError 500 `bad-claims`):
 * claims that ring or issuer may not state (claims.ts KIND_KEYS), an aud that isn't 1 to
 * MAX_SEAL_AUD distinct Workers (a pack grant's: the engine alone), a name (login, token id,
 * session, rid) over its length, a token's ref or path over its UTF-8 bytes, a chain over
 * MAX_CLAIMS_CHAIN, queues over MAX_CLAIMS_QUEUES, a token over its caps, a service claim with other
 * than exactly one of `on`, `anonymous` and `for`, a pack grant off its shape, an `exp` further
 * than its kind's lifetime from `now`, or a seal over its bound. Over a cap is refused, not cut: a
 * cut chain would name a different chain. `now` is this isolate's clock unless a test passes one.
 */
async function signClaims(
  key: ClaimsSigningKey,
  params: ClaimsSignParams,
  now: number = Date.now(),
): Promise<string> {
  const why = signRefusal(key, params, now);
  if (why !== undefined) throw badClaims(why);
  const input = sealSigningInput({
    v: SEAL_VERSION,
    iss: key.iss,
    kid: key.kid,
    sub: params.sub,
    aud: params.aud,
    exp: params.exp,
    rid: params.rid,
  });
  const signature = new Uint8Array(
    await crypto.subtle.sign("Ed25519", key.key, input.bytes),
  );
  const seal = formatSeal(input.encoded, signature);
  if (seal.length > boundOf(params.sub))
    throw badClaims("a seal is over " + String(boundOf(params.sub)) + " bytes");
  return seal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The entries of a private ring, `json` as a SERVICE_KEYS or PRINCIPAL_KEYS secret holds it:
 * `[{kid, privateJwk: {kty: "OKP", crv: "Ed25519", d, x}}]`. Refused (HttpError 500
 * `claims-config`, naming `name` but never a key): not JSON, not a list, empty, an entry without
 * a kid of CLAIMS_KID's form, a kid twice, or a JWK that isn't a private Ed25519 one.
 */
function readPrivateRing(name: string, json: string): ClaimsPrivateEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw badKey(name + " isn't JSON");
  }
  if (!Array.isArray(parsed)) throw badKey(name + " isn't a list");
  if (parsed.length === 0) throw badKey(name + " is empty: nothing signs");
  const entries: ClaimsPrivateEntry[] = [];
  for (const item of parsed) {
    if (
      !isRecord(item) ||
      typeof item.kid !== "string" ||
      !CLAIMS_KID.test(item.kid)
    )
      throw badKey(name + " has an entry without a kid");
    const { kid, privateJwk: jwk } = item;
    if (entries.some((entry) => entry.kid === kid))
      throw badKey(name + " lists kid " + kid + " twice");
    if (
      !isRecord(jwk) ||
      jwk.kty !== "OKP" ||
      jwk.crv !== "Ed25519" ||
      typeof jwk.d !== "string" ||
      jwk.d === "" ||
      typeof jwk.x !== "string" ||
      jwk.x === ""
    )
      throw badKey(name + "'s " + kid + " isn't a private Ed25519 JWK");
    entries.push({ kid, d: jwk.d, x: jwk.x });
  }
  return entries;
}

const imported = new Map<string, Promise<ClaimsSigningKey>>();

/**
 * The key `ring.iss` signs with: the first entry of `json`, its private ring (readPrivateRing),
 * as `ring.ring` says it is. A principal ring is auth's alone. Cached per ring and json string, set
 * before the first await so concurrent first calls share one import; a failure (HttpError 500
 * `claims-config`) isn't kept.
 */
function importSigningKey(
  json: string,
  ring: ClaimsRingOf,
): Promise<ClaimsSigningKey> {
  const cacheKey = JSON.stringify([ring.iss, ring.ring, json]);
  const cached = imported.get(cacheKey);
  if (cached !== undefined) return cached;
  const name = ring.ring === "principal" ? "PRINCIPAL_KEYS" : "SERVICE_KEYS";
  const promise = (async () => {
    if (ring.ring === "principal" && ring.iss !== "auth")
      throw badKey("PRINCIPAL_KEYS is auth's alone, not " + ring.iss + "'s");
    const [first] = readPrivateRing(name, json);
    if (first === undefined) throw badKey(name + " is empty: nothing signs");
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", d: first.d, x: first.x },
      { name: "Ed25519" },
      false,
      ["sign"],
    );
    return { iss: ring.iss, ring: ring.ring, kid: first.kid, key };
  })();
  imported.set(cacheKey, promise);
  void promise.catch(() => imported.delete(cacheKey));
  return promise;
}

export type {
  ClaimsPrivateEntry as PrivateEntry,
  ClaimsRingOf as RingOf,
  ClaimsSigningKey as SigningKey,
  ClaimsSignParams as SignParams,
};
export { importSigningKey, readPrivateRing, signClaims };
