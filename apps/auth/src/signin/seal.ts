// auth's own short-lived seals (system-design.md, "Sign-in"): what a sign-in carries between its
// redirect out and the callback (state, nonce, PKCE verifier, intent), and between the callback and
// choosing a login. Each is `<kid>.<payload>.<mac>`: the payload is base64url JSON with its purpose
// (`use`) and expiry (`exp`, ms), and the mac is HMAC-SHA-256 under AUTH_SEAL_KEYS[kid] over
// "<kid>.<payload>". The ring is `[{kid, key}]`, key base64 of at least 32 bytes, the first key
// sealing and every key opening, so a ring rotates by prepending a key and dropping the old one once
// its seals have expired (minutes). Nothing here outlives a sign-in.
import { b64url, unb64url } from "@githost/lib/bytes";

/** An HMAC key as Web Crypto imports it. */
type HmacKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** One key of the ring. */
interface SealKey {
  readonly kid: string;
  readonly key: HmacKey;
}

/** The longest seal opened: a cookie stays well under browsers' 4 KB. */
const MAX_SEAL = 4096;
const KID = /^[A-Za-z0-9_]{1,32}$/;
const MIN_KEY_BYTES = 32;

const encoder = new TextEncoder();
const rings = new Map<string, Promise<readonly SealKey[]>>();

/** The base64 (or base64url) key's bytes, or undefined. */
function keyBytes(text: string): Uint8Array<ArrayBuffer> | undefined {
  return unb64url(
    text.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
  );
}

async function readRing(text: string): Promise<readonly SealKey[]> {
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const entries: unknown[] = list;
  const ring: SealKey[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const kid: unknown = Reflect.get(entry, "kid");
    const key: unknown = Reflect.get(entry, "key");
    if (typeof kid !== "string" || !KID.test(kid) || typeof key !== "string")
      continue;
    const bytes = keyBytes(key);
    if (bytes === undefined || bytes.length < MIN_KEY_BYTES) continue;
    if (ring.some((k) => k.kid === kid)) continue;
    ring.push({
      kid,
      key: await crypto.subtle.importKey(
        "raw",
        bytes,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign", "verify"],
      ),
    });
  }
  return ring;
}

/** AUTH_SEAL_KEYS as a ring, cached per value. A malformed entry is left out: it seals nothing. */
function importSealRing(text: string): Promise<readonly SealKey[]> {
  let ring = rings.get(text);
  if (ring === undefined) {
    ring = readRing(text);
    rings.set(text, ring);
  }
  return ring;
}

/** `value` sealed for `use`, for `ttlMs` from `now`. Throws when the ring has no key. */
async function seal(
  ringText: string,
  use: string,
  value: Readonly<Record<string, unknown>>,
  ttlMs: number,
  now: number,
): Promise<string> {
  const [first] = await importSealRing(ringText);
  if (first === undefined) throw new Error("AUTH_SEAL_KEYS has no key");
  const payload = b64url(
    encoder.encode(JSON.stringify({ ...value, use, exp: now + ttlMs })),
  );
  const signed = first.kid + "." + payload;
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", first.key, encoder.encode(signed)),
  );
  return signed + "." + b64url(mac);
}

/**
 * The sealed value, or undefined when it's missing, malformed, under a key the ring no longer
 * holds, changed, for another use, or expired.
 */
async function unseal(
  ringText: string,
  use: string,
  sealed: string | undefined,
  now: number,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  if (sealed === undefined || sealed === "" || sealed.length > MAX_SEAL)
    return undefined;
  const [kid, payload, mac, extra] = sealed.split(".");
  if (
    kid === undefined ||
    payload === undefined ||
    payload === "" ||
    mac === undefined ||
    extra !== undefined
  )
    return undefined;
  const key = (await importSealRing(ringText)).find((k) => k.kid === kid);
  const macBytes = unb64url(mac);
  if (key === undefined || macBytes === undefined) return undefined;
  const ok = await crypto.subtle.verify(
    "HMAC",
    key.key,
    macBytes,
    encoder.encode(kid + "." + payload),
  );
  if (!ok) return undefined;
  const bytes = unb64url(payload);
  if (bytes === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const exp: unknown = Reflect.get(value, "exp");
  if (
    Reflect.get(value, "use") !== use ||
    typeof exp !== "number" ||
    exp <= now
  )
    return undefined;
  const fields: [string, unknown][] = Object.entries(value);
  return Object.fromEntries(fields);
}

/** 32 random bytes, base64url: states, nonces and PKCE verifiers (43 characters). */
const randomToken = (): string =>
  b64url(crypto.getRandomValues(new Uint8Array(32)));

/** SHA-256, base64url: a PKCE challenge, or a code kept only as its hash. */
async function sha256b64url(text: string): Promise<string> {
  return b64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))),
  );
}

export { randomToken, seal, sha256b64url, unseal };
