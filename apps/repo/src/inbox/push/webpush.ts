// Web Push, the wire half (the gateway's push/webpush.ts and push/channel.ts webPush): a message
// encrypted for one browser subscription (RFC 8291, `aes128gcm` of RFC 8188) and signed for the push
// service with VAPID (RFC 8292), sent as one POST (RFC 8030) with a TTL, an Urgency and a Topic, so
// the push service keeps only the newest message per subject for a device that's offline. WebCrypto
// only. Building a request makes no subrequest; sending it is exactly one.
import type {
  CryptoKey,
  CryptoKeyPair,
  SubtleCryptoDeriveKeyAlgorithm,
} from "@cloudflare/workers-types";
import { isObject, isStr } from "../../tenant/tenant-parse.ts";
import type { Push, PushAddress, PushOutcome } from "../inbox-context.ts";
import { pushServiceAllowed } from "./push-service.ts";

/** The application server's VAPID key pair (VAPID_KEYS) and contact (VAPID_SUBJECT). */
interface Vapid {
  /** Uncompressed P-256 public key (65 bytes), base64url. */
  readonly publicKey: string;
  /** The private scalar d (32 bytes), base64url. */
  readonly privateKey: string;
  /** A mailto: or https: URI the push service can reach the operator at. */
  readonly subject: string;
}

/** A push service accepts at most 4096 bytes of body: 3993 bytes of payload in one record. */
const MAX_PAYLOAD = 4096 - 86 - 16 - 1;
/** Seconds a push service keeps a push for an offline device: a day, then the Inbox has it. */
const PUSH_TTL = 86_400;

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(s: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return undefined;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return undefined;
  }
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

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
    throw new Error(
      what + ": expected " + String(length) + " bytes of base64url",
    );
  return b;
}

/** The public point's JWK coordinates, from its uncompressed form (0x04 ‖ x ‖ y). */
function point(pub: Uint8Array): { x: string; y: string } {
  if (pub[0] !== 4) throw new Error("public key: not an uncompressed point");
  return { x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)) };
}

/** ECDH's derive parameters: WebCrypto names the peer key `public`, which workers-types spells `$public`. */
const ecdhWith = (peer: CryptoKey): SubtleCryptoDeriveKeyAlgorithm =>
  Object.assign({ name: "ECDH" }, { public: peer });

const isKeyPair = (k: CryptoKey | CryptoKeyPair): k is CryptoKeyPair =>
  "privateKey" in k;

/** The body for one subscription: RFC 8291's key derivation, then one aes128gcm record. */
async function encrypt(
  sub: PushAddress,
  payload: Uint8Array,
): Promise<Uint8Array> {
  if (payload.length > MAX_PAYLOAD)
    throw new Error("push payload over " + String(MAX_PAYLOAD) + " bytes");
  const uaPublic = bytes(sub.p256dh, "p256dh", 65);
  const authSecret = bytes(sub.auth, "auth", 16);
  const ua = await crypto.subtle.importKey(
    "raw",
    uaPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const sender = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  if (!isKeyPair(sender)) throw new Error("ECDH: expected a key pair");
  const exported = await crypto.subtle.exportKey("raw", sender.publicKey);
  if (!(exported instanceof ArrayBuffer))
    throw new Error("ECDH: expected raw key bytes");
  const asPublic = new Uint8Array(exported);
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(ecdhWith(ua), sender.privateKey, 256),
  );
  // RFC 8291 §3.3: IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info" ‖ 0 ‖ ua_public ‖ as_public, 32).
  const ikm = await expand(
    await hmac(authSecret, ecdhSecret),
    concat(enc.encode("WebPush: info\0"), uaPublic, asPublic),
    32,
  );
  // RFC 8188 §2.2–2.3: CEK and nonce from the salt.
  const salt = crypto.getRandomValues(new Uint8Array(16));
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

/** RFC 8292's Authorization: `vapid t=<ES256 JWT>, k=<public key>`, for the endpoint's origin, 12 hours. */
async function vapidAuthorization(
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
  const input = head + "." + claims;
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      await signingKey(v),
      enc.encode(input),
    ),
  );
  return (
    "vapid t=" +
    input +
    "." +
    b64url(sig) +
    ", k=" +
    v.publicKey.replace(/=+$/, "")
  );
}

/** A subject's collapse key: ≤ 32 base64url characters, a hash of the subject's key. */
async function topicOf(key: string): Promise<string> {
  const h = new Uint8Array(
    await crypto.subtle.digest("SHA-256", enc.encode(key)),
  );
  return b64url(h).slice(0, 32);
}

/** The VAPID config, or undefined when the instance hasn't set it (push off). */
function vapidOf(env: {
  readonly VAPID_KEYS: string;
  readonly VAPID_SUBJECT: string;
  readonly PUBLIC_ORIGIN: string;
}): Vapid | undefined {
  if (env.VAPID_KEYS === "") return undefined;
  let k: unknown;
  try {
    k = JSON.parse(env.VAPID_KEYS);
  } catch {
    k = undefined;
  }
  if (!isObject(k) || !isStr(k.publicKey) || !isStr(k.privateKey))
    throw new Error("VAPID_KEYS: expected {publicKey, privateKey}");
  // RFC 8292 §2.1: a mailto: or https: contact. By default the instance's own origin when it's
  // https; otherwise a mailto: at its host.
  const origin = new URL(env.PUBLIC_ORIGIN);
  const subject =
    env.VAPID_SUBJECT !== ""
      ? env.VAPID_SUBJECT
      : origin.protocol === "https:"
        ? origin.origin + "/"
        : "mailto:githost@" + origin.hostname;
  return { publicKey: k.publicKey, privateKey: k.privateKey, subject };
}

function retryAfter(res: Response, now: number): number {
  const h = res.headers.get("retry-after");
  const s = h === null ? NaN : Number(h);
  if (Number.isFinite(s) && s >= 0) return now + Math.min(s, 3600) * 1000;
  const d = h === null ? NaN : Date.parse(h);
  return Number.isFinite(d) ? Math.min(d, now + 3_600_000) : now + 60_000;
}

/** One push to one subscription: exactly one subrequest, its answer as an outcome. */
async function sendWebPush(
  env: {
    readonly VAPID_KEYS: string;
    readonly VAPID_SUBJECT: string;
    readonly PUBLIC_ORIGIN: string;
    readonly PUSH_ORIGINS?: string | undefined;
  },
  sub: PushAddress,
  push: Push,
  now: number,
): Promise<PushOutcome> {
  const vapid = vapidOf(env);
  if (vapid === undefined) return { kind: "refused", status: 0 };
  if (!pushServiceAllowed(env.PUSH_ORIGINS, sub.endpoint))
    return { kind: "refused", status: 0 };
  const tag = await topicOf(push.key);
  // What the service worker receives (apps/web's sw.ts reads it): small, versioned.
  const wire = {
    v: 1,
    title: push.title,
    body: push.body,
    url: push.url,
    tag,
    thread: push.threadId,
  };
  const request = new Request(sub.endpoint, {
    method: "POST",
    headers: {
      authorization: await vapidAuthorization(vapid, sub.endpoint, now),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: String(PUSH_TTL),
      urgency: "normal",
      topic: tag,
    },
    body: await encrypt(sub, enc.encode(JSON.stringify(wire))),
  });
  let res: Response;
  try {
    res = await fetch(request, { redirect: "manual" });
  } catch (error) {
    console.warn("push to " + new URL(sub.endpoint).host + " failed", error);
    return { kind: "retry", after: now + 60_000 };
  }
  await res.body?.cancel();
  if (res.status >= 200 && res.status < 300) return { kind: "sent" };
  if (res.status === 404 || res.status === 410) return { kind: "gone" };
  if (res.status === 429 || res.status >= 500)
    return { kind: "retry", after: retryAfter(res, now) };
  return { kind: "refused", status: res.status };
}

export { PUSH_TTL, sendWebPush, topicOf, vapidOf };
