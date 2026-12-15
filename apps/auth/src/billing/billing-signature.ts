// Stripe-Signature verification, ported from gateway's billing-signature.ts (https://docs.stripe.com/webhooks#verify-manually), with WebCrypto.
//
// The header is `t=<unix seconds>,v1=<hex>[,v1=<hex>…][,v0=…][,other=…]`. The signed payload is
// `${t}.${raw body}`, HMAC-SHA256 keyed with the whole `whsec_…` secret. Any v1 may match (Stripe
// sends one per active secret while a secret is rolled); v0 and unknown entries are ignored. A
// timestamp outside the tolerance is refused, so a captured delivery can't be replayed later.

/** Stripe's libraries' default: five minutes either way. */
const SIGNATURE_TOLERANCE_S = 300;

type SignatureCheck =
  | { readonly ok: true; readonly timestamp: number }
  | { readonly ok: false; readonly reason: string };

const enc = new TextEncoder();

function hexToBytes(hex: string): Uint8Array | undefined {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) return undefined;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++)
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function verifyStripeSignature(
  secret: string,
  header: string | null,
  payload: string,
  nowS: number,
  toleranceS = SIGNATURE_TOLERANCE_S,
): Promise<SignatureCheck> {
  // An empty header is no header.
  if (header === null || header === "")
    return { ok: false, reason: "no Stripe-Signature header" };
  let t: number | undefined;
  const v1: Uint8Array[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") t = /^\d{1,12}$/.test(v) ? Number(v) : undefined;
    else if (k === "v1") {
      const b = hexToBytes(v);
      if (b !== undefined) v1.push(b);
    }
  }
  if (t === undefined)
    return { ok: false, reason: "no timestamp in Stripe-Signature" };
  if (v1.length === 0)
    return { ok: false, reason: "no v1 signature in Stripe-Signature" };
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      enc.encode(String(t) + "." + payload),
    ),
  );
  // Every candidate is compared in constant time, and all of them are, so timing says nothing.
  let match = false;
  for (const s of v1)
    if (
      s.length === expected.length &&
      crypto.subtle.timingSafeEqual(s, expected)
    )
      match = true;
  if (!match) return { ok: false, reason: "signature doesn't match" };
  if (Math.abs(nowS - t) > toleranceS)
    return { ok: false, reason: "timestamp outside the tolerance" };
  return { ok: true, timestamp: t };
}

/** Sign a payload as Stripe does: tests and scripts/stripe-check.ts's fixtures. */
async function signStripePayload(
  secret: string,
  payload: string,
  t: number,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      enc.encode(String(t) + "." + payload),
    ),
  );
  return (
    "t=" +
    String(t) +
    ",v1=" +
    [...signature].map((b) => b.toString(16).padStart(2, "0")).join("")
  );
}

export type { SignatureCheck };
export {
  SIGNATURE_TOLERANCE_S,
  verifyStripeSignature as verify,
  signStripePayload as sign,
};
