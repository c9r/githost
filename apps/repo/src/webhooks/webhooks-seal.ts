// A webhook's secret at rest: AES-GCM under a key derived by HKDF from DATA_KEYS for this one use,
// bound to the repository, as `s1.<kid>.<base64url of iv and ciphertext>`. Sealed with the ring's
// first key; opened with whichever key its kid names, so the ring rotates without a rewrite. The
// secret is opened only to sign a delivery, inside the Domain: it never leaves it.

const SEALED = "s1.";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface SealKey {
  readonly kid: string;
  readonly key: CryptoKey;
}

const rings = new Map<string, Promise<readonly SealKey[]>>();

/** This module's own HKDF use; another use (CI secrets) passes its own, so keys never cross uses. */
const WEBHOOK_USE = "githost webhook secret v1";

function isEntry(v: unknown): v is { kid: string; key: string } {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof Reflect.get(v, "kid") === "string" &&
    typeof Reflect.get(v, "key") === "string"
  );
}

/** DATA_KEYS as this use's keys; a malformed entry is left out. */
async function readRing(
  text: string,
  use: string,
): Promise<readonly SealKey[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const ring: SealKey[] = [];
  for (const e of parsed) {
    if (!isEntry(e)) continue;
    const raw = Uint8Array.from(atob(e.key), (c) => c.charCodeAt(0));
    if (raw.length !== 32) continue;
    const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, [
      "deriveKey",
    ]);
    ring.push({
      kid: e.kid,
      key: await crypto.subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: new Uint8Array(0),
          info: encoder.encode(use),
        },
        base,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      ),
    });
  }
  return ring;
}

function ringOf(text: string, use: string): Promise<readonly SealKey[]> {
  const at = use + "\n" + text;
  let ring = rings.get(at);
  if (ring === undefined) {
    ring = readRing(text, use);
    rings.set(at, ring);
  }
  return ring;
}

const boundTo = (repoId: number): Uint8Array<ArrayBuffer> =>
  encoder.encode("r" + String(repoId));

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function unb64url(s: string): Uint8Array<ArrayBuffer> | null {
  try {
    return Uint8Array.from(
      atob(s.replaceAll("-", "+").replaceAll("_", "/")),
      (c) => c.charCodeAt(0),
    );
  } catch {
    return null;
  }
}

/** `secret` sealed for `repoId`. Throws when DATA_KEYS has no key: a secret is never kept in clear. */
async function sealSecret(
  keys: string,
  repoId: number,
  secret: string,
  use: string = WEBHOOK_USE,
): Promise<string> {
  const [first] = await ringOf(keys, use);
  if (first === undefined) throw new Error("DATA_KEYS has no key");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: boundTo(repoId) },
      first.key,
      encoder.encode(secret),
    ),
  );
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return SEALED + first.kid + "." + b64url(out);
}

/** The secret `sealed` holds, or null when no key of DATA_KEYS opens it for `repoId`. */
async function openSecret(
  keys: string,
  repoId: number,
  sealed: string,
  use: string = WEBHOOK_USE,
): Promise<string | null> {
  if (!sealed.startsWith(SEALED)) return null;
  const [kid, body, ...rest] = sealed.slice(SEALED.length).split(".");
  if (kid === undefined || body === undefined || rest.length > 0) return null;
  const key = (await ringOf(keys, use)).find((k) => k.kid === kid);
  const bytes = unb64url(body);
  if (key === undefined || bytes === null || bytes.length < 13) return null;
  try {
    return decoder.decode(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: bytes.slice(0, 12),
          additionalData: boundTo(repoId),
        },
        key.key,
        bytes.slice(12),
      ),
    );
  } catch {
    return null;
  }
}

export { openSecret, sealSecret };
