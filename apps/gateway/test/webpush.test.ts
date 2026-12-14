import type { CryptoKeyPair, JsonWebKey } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { b64url, unb64url } from "../src/signin/seal";
import {
  ecdhWith,
  encrypt,
  pushRequest,
  topicOf,
  vapidAuthorization,
  type Subscription,
  type Vapid,
} from "../src/push/webpush";

const bin = (s: string): Uint8Array => {
  const b = unb64url(s);
  if (b === undefined) throw new Error(`not base64url: ${s}`);
  return b;
};
const enc = new TextEncoder();

async function ecdhPair(pub: string, priv: string): Promise<CryptoKeyPair> {
  const p = bin(pub);
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: b64url(p.slice(1, 33)),
    y: b64url(p.slice(33, 65)),
  };
  return {
    publicKey: await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDH", namedCurve: "P-256" },
      true,
      [],
    ),
    privateKey: await crypto.subtle.importKey(
      "jwk",
      { ...jwk, d: priv },
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    ),
  };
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
const cat = (...p: Uint8Array[]) => {
  const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of p) {
    o.set(x, i);
    i += x.length;
  }
  return o;
};

/**
 * The user agent's side, written here from RFC 8291 §3.4 and RFC 8188 §2 without the module's
 * helpers: read the header, derive with the receiver's private key, open the record, strip the
 * delimiter. Returns the plaintext.
 */
async function decrypt(
  body: Uint8Array,
  ua: CryptoKeyPair,
  uaPublic: Uint8Array,
  auth: Uint8Array,
): Promise<Uint8Array> {
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset).getUint32(16);
  const idlen = body[20] ?? 0;
  expect(idlen).toBe(65);
  const asPublic = body.slice(21, 21 + idlen);
  const record = body.slice(21 + idlen);
  expect(record.length).toBeLessThanOrEqual(rs);
  const as = await crypto.subtle.importKey(
    "raw",
    asPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdh = new Uint8Array(
    await crypto.subtle.deriveBits(ecdhWith(as), ua.privateKey, 256),
  );
  const one = new Uint8Array([1]);
  const ikm = (
    await hmac(
      await hmac(auth, ecdh),
      cat(enc.encode("WebPush: info\0"), uaPublic, asPublic, one),
    )
  ).slice(0, 32);
  const prk = await hmac(salt, ikm);
  const cek = (
    await hmac(prk, cat(enc.encode("Content-Encoding: aes128gcm\0"), one))
  ).slice(0, 16);
  const nonce = (
    await hmac(prk, cat(enc.encode("Content-Encoding: nonce\0"), one))
  ).slice(0, 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, [
    "decrypt",
  ]);
  const padded = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, record),
  );
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  expect(padded[end]).toBe(2); // the last record's delimiter
  return padded.slice(0, end);
}

// RFC 8291 §5 and Appendix A.
const V = {
  plaintext: "When I grow up, I want to be a watermelon",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  uaPublic:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  asPublic:
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  body: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

describe("Web Push encryption (RFC 8291)", () => {
  it("matches the RFC's example byte for byte", async () => {
    const body = await encrypt(
      {
        endpoint: "https://push.example.net/x",
        p256dh: V.uaPublic,
        auth: V.auth,
      },
      enc.encode(V.plaintext),
      { salt: bin(V.salt), sender: await ecdhPair(V.asPublic, V.asPrivate) },
    );
    expect(b64url(body)).toBe(V.body);
  });

  it("round-trips a fresh message through the user agent's decrypt", async () => {
    const ua = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const uaPublic = new Uint8Array(
      (await crypto.subtle.exportKey("raw", ua.publicKey)) as ArrayBuffer,
    );
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const sub: Subscription = {
      endpoint: "https://push.example.net/x",
      p256dh: b64url(uaPublic),
      auth: b64url(auth),
    };
    const payload = enc.encode(
      JSON.stringify({ title: "atlas #12 Cache lookups", body: "é ✓" }),
    );
    const a = await encrypt(sub, payload);
    const b = await encrypt(sub, payload);
    expect(b64url(a)).not.toBe(b64url(b)); // a fresh salt and sender key each time
    expect(new TextDecoder().decode(await decrypt(a, ua, uaPublic, auth))).toBe(
      new TextDecoder().decode(payload),
    );
  });

  it("refuses a payload a push service wouldn't take", async () => {
    await expect(
      encrypt(
        { endpoint: "https://p.example/x", p256dh: V.uaPublic, auth: V.auth },
        new Uint8Array(4000),
      ),
    ).rejects.toThrow(/over/);
  });
});

describe("VAPID (RFC 8292)", () => {
  async function vapid(): Promise<Vapid> {
    const k = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey(
      "jwk",
      k.privateKey,
    )) as JsonWebKey;
    const pub = new Uint8Array(
      (await crypto.subtle.exportKey("raw", k.publicKey)) as ArrayBuffer,
    );
    return {
      publicKey: b64url(pub),
      privateKey: jwk.d ?? "",
      subject: "mailto:ops@githost.test",
    };
  }

  it("signs a JWT for the endpoint's origin that verifies under k", async () => {
    const v = await vapid();
    const now = Date.UTC(2026, 11, 13);
    const h = await vapidAuthorization(
      v,
      "https://fcm.googleapis.com/fcm/send/abc",
      now,
    );
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h);
    expect(m).not.toBeNull();
    const [, head, claims, sig, k] = m ?? [];
    expect(k).toBe(v.publicKey);
    expect(JSON.parse(new TextDecoder().decode(bin(head ?? "")))).toEqual({
      typ: "JWT",
      alg: "ES256",
    });
    const c = JSON.parse(new TextDecoder().decode(bin(claims ?? ""))) as {
      aud: string;
      exp: number;
      sub: string;
    };
    expect(c.aud).toBe("https://fcm.googleapis.com");
    expect(c.sub).toBe(v.subject);
    expect(c.exp - now / 1000).toBeGreaterThan(0);
    expect(c.exp - now / 1000).toBeLessThanOrEqual(24 * 3600);
    const key = await crypto.subtle.importKey(
      "raw",
      bin(k ?? ""),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        bin(sig ?? ""),
        enc.encode(`${head}.${claims}`),
      ),
    ).toBe(true);
  });

  it("a push request carries the encoding, TTL, Urgency and a valid Topic", async () => {
    const v = await vapid();
    const topic = await topicOf("acme/atlas|Issue|12");
    expect(topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(await topicOf("acme/atlas|Issue|12")).toBe(topic);
    expect(await topicOf("acme/atlas|Issue|13")).not.toBe(topic);
    const r = await pushRequest(
      v,
      {
        endpoint: "https://web.push.apple.com/Q1",
        p256dh: V.uaPublic,
        auth: V.auth,
      },
      enc.encode("{}"),
      { ttl: 86_400, urgency: "normal", topic },
      Date.now(),
    );
    expect(r.method).toBe("POST");
    expect(r.headers.get("content-encoding")).toBe("aes128gcm");
    expect(r.headers.get("ttl")).toBe("86400");
    expect(r.headers.get("urgency")).toBe("normal");
    expect(r.headers.get("topic")).toBe(topic);
    expect(r.headers.get("authorization")).toMatch(/^vapid t=.+, k=/);
  });
});

describe("VAPID config", () => {
  it("defaults the contact to an https origin, or a mailto: at an http one (push services refuse http:)", async () => {
    const { vapidOf } = await import("../src/push/channel");
    const VAPID_KEYS = JSON.stringify({ publicKey: "p", privateKey: "k" });
    expect(
      vapidOf({
        VAPID_KEYS,
        VAPID_SUBJECT: "",
        PUBLIC_ORIGIN: "https://git.example.com",
      })?.subject,
    ).toBe("https://git.example.com/");
    expect(
      vapidOf({
        VAPID_KEYS,
        VAPID_SUBJECT: "",
        PUBLIC_ORIGIN: "http://127.0.0.1:8787",
      })?.subject,
    ).toBe("mailto:githost@127.0.0.1");
    expect(
      vapidOf({
        VAPID_KEYS,
        VAPID_SUBJECT: "mailto:ops@example.com",
        PUBLIC_ORIGIN: "https://git.example.com",
      })?.subject,
    ).toBe("mailto:ops@example.com");
    expect(
      vapidOf({ VAPID_KEYS: "", VAPID_SUBJECT: "", PUBLIC_ORIGIN: "" }),
    ).toBeUndefined();
  });
});
