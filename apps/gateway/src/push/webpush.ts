// Web Push, the wire half: a message encrypted for one browser subscription (RFC 8291,
// `aes128gcm` of RFC 8188) and signed for the push service with VAPID (RFC 8292), sent as one
// POST (RFC 8030) with a TTL, an Urgency and a Topic, so the push service keeps only the newest
// message per subject for a device that's offline. WebCrypto only (ECDH and ECDSA on P-256, HMAC,
// AES-GCM): no Node crypto, nothing that grows with anything. Building a request makes no
// subrequest; sending it is exactly one.

import type {
  CryptoKeyPair,
  SubtleCryptoDeriveKeyAlgorithm,
} from "@cloudflare/workers-types";
import { b64url, unb64url } from "../signin/seal";

/** A browser's PushSubscription, as `subscription.toJSON()` gives it. */
export interface Subscription {
  endpoint: string;
  /** The user agent's P-256 public key, uncompressed (65 bytes), base64url. */
  p256dh: string;
  /** The user agent's 16-byte authentication secret, base64url. */
  auth: string;
}

/** The application server's VAPID key pair (config: VAPID_KEYS) and contact (VAPID_SUBJECT). */
export interface Vapid {
  /** Uncompressed P-256 public key (65 bytes), base64url: the browser's applicationServerKey. */
  publicKey: string;
  /** The private scalar d (32 bytes), base64url. */
  privateKey: string;
  /** A mailto: or https: URI the push service can reach the operator at. */
  subject: string;
}

export type Urgency = "very-low" | "low" | "normal" | "high";

export interface PushOptions {
  /** Seconds the push service keeps the message for an offline device (RFC 8030 §5.2). */
  ttl: number;
  urgency: Urgency;
  /** Collapse key (RFC 8030 §5.4): ≤ 32 characters of the base64url alphabet; see `topicOf`. */
  topic: string | undefined;
}

/** A push service accepts at most 4096 bytes of body (RFC 8291 §4): 3993 bytes of payload in one record. */
export const MAX_PAYLOAD = 4096 - 86 - 16 - 1;

const enc = new TextEncoder();
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

/** HKDF-Expand for one block (every length here is ≤ 32). */
async function expand(
  prk: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  return (await hmac(prk, concat(info, new Uint8Array([1])))).slice(0, length);
}

function bytes(s: string, what: string, length: number): Uint8Array {
  const b = unb64url(s.replace(/=+$/, ""));
  if (b === undefined || b.length !== length)
    throw new Error(`${what}: expected ${length} bytes of base64url`);
  return b;
}

/** The public point's JWK coordinates, from its uncompressed form (0x04 ‖ x ‖ y). */
function point(pub: Uint8Array): { x: string; y: string } {
  if (pub[0] !== 4) throw new Error("public key: not an uncompressed point");
  return { x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)) };
}

/**
 * ECDH's derive parameters. WebCrypto names the peer key `public`; workers-types spells it
 * `$public` (a reserved word in its generator), so the object is built without a literal's
 * excess-property check rather than cast.
 */
export const ecdhWith = (peer: CryptoKey): SubtleCryptoDeriveKeyAlgorithm =>
  Object.assign({ name: "ECDH" }, { public: peer });

/** Optional for tests: fixed salt and sender key, so a vector can be checked. */
export interface EncryptFixed {
  salt: Uint8Array;
  sender: CryptoKeyPair;
}

/**
 * The body for one subscription: RFC 8291's key derivation, then one aes128gcm record (RFC 8188)
 * with the sender's public key as its keyid. The plaintext is the payload, the last-record
 * delimiter 0x02, and no padding.
 */
export async function encrypt(
  sub: Subscription,
  payload: Uint8Array,
  fixed?: EncryptFixed,
): Promise<Uint8Array> {
  if (payload.length > MAX_PAYLOAD)
    throw new Error(
      `push payload is ${payload.length} bytes, over ${MAX_PAYLOAD}`,
    );
  const uaPublic = bytes(sub.p256dh, "p256dh", 65);
  const authSecret = bytes(sub.auth, "auth", 16);
  const ua = await crypto.subtle.importKey(
    "raw",
    uaPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const sender =
    fixed?.sender ??
    ((await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair);
  const asPublic = new Uint8Array(
    (await crypto.subtle.exportKey("raw", sender.publicKey)) as ArrayBuffer,
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(ecdhWith(ua), sender.privateKey, 256),
  );
  // RFC 8291 §3.3: IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info" ‖ 0 ‖ ua_public ‖ as_public, 32).
  const prkKey = await hmac(authSecret, ecdhSecret);
  const ikm = await expand(
    prkKey,
    concat(enc.encode("WebPush: info\0"), uaPublic, asPublic),
    32,
  );
  // RFC 8188 §2.2–2.3: CEK and nonce from the salt.
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = await expand(
    prk,
    enc.encode("Content-Encoding: aes128gcm\0"),
    16,
  );
  const nonce = await expand(prk, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, [
    "encrypt",
  ]);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      key,
      concat(payload, new Uint8Array([2])),
    ),
  );
  // Header: salt (16) ‖ rs (4, big-endian) ‖ idlen (1) ‖ keyid (65).
  const header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = 65;
  header.set(asPublic, 21);
  return concat(header, sealed);
}

const signing = new Map<string, Promise<CryptoKey>>();
function signingKey(v: Vapid): Promise<CryptoKey> {
  let k = signing.get(v.privateKey);
  if (k === undefined) {
    k = crypto.subtle.importKey(
      "jwk",
      {
        kty: "EC",
        crv: "P-256",
        ...point(bytes(v.publicKey, "VAPID public key", 65)),
        d: b64url(bytes(v.privateKey, "VAPID private key", 32)),
        ext: false,
      },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    signing.set(v.privateKey, k);
  }
  return k;
}

/**
 * RFC 8292's Authorization header for a push service: `vapid t=<ES256 JWT>, k=<public key>`, the
 * JWT's audience the endpoint's origin, expiring in 12 hours (the limit is 24).
 */
export async function vapidAuthorization(
  v: Vapid,
  endpoint: string,
  now: number,
): Promise<string> {
  const head = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(
    enc.encode(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor(now / 1000) + 12 * 3600,
        sub: v.subject,
      }),
    ),
  );
  const input = `${head}.${claims}`;
  // WebCrypto's ECDSA signature is r ‖ s (64 bytes), which is JWS's ES256 form.
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      await signingKey(v),
      enc.encode(input),
    ),
  );
  return `vapid t=${input}.${b64url(sig)}, k=${v.publicKey.replace(/=+$/, "")}`;
}

/** A subject's collapse key: RFC 8030 allows ≤ 32 base64url characters, so a hash of the subject's key. */
export async function topicOf(key: string): Promise<string> {
  const h = new Uint8Array(
    await crypto.subtle.digest("SHA-256", enc.encode(key)),
  );
  return b64url(h).slice(0, 32);
}

/** The request that delivers `payload` to one subscription. Building it makes no subrequest. */
export async function pushRequest(
  v: Vapid,
  sub: Subscription,
  payload: Uint8Array,
  opts: PushOptions,
  now: number,
): Promise<Request> {
  const headers = new Headers({
    authorization: await vapidAuthorization(v, sub.endpoint, now),
    "content-encoding": "aes128gcm",
    "content-type": "application/octet-stream",
    ttl: String(Math.max(0, Math.floor(opts.ttl))),
    urgency: opts.urgency,
  });
  if (opts.topic !== undefined) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(opts.topic))
      throw new Error("Topic: 1–32 characters of base64url");
    headers.set("topic", opts.topic);
  }
  return new Request(sub.endpoint, {
    method: "POST",
    headers,
    body: await encrypt(sub, payload),
  });
}

/** A push endpoint githost will post to: https (http only for a loopback stand-in in development). */
export function endpointAllowed(endpoint: string, loopback: boolean): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.username !== "" || u.password !== "") return false;
  if (u.protocol === "https:") return true;
  return (
    loopback &&
    u.protocol === "http:" &&
    (u.hostname === "127.0.0.1" || u.hostname === "localhost")
  );
}
