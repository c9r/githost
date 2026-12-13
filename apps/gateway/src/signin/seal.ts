// Short-lived signed cookies for the sign-in flow (HMAC-SHA-256 with AUTH_SECRET). They hold
// only what the flow needs between the redirect out and the callback (state, nonce, PKCE
// verifier, intent) or between the callback and choosing a username: nothing that outlives
// a few minutes, and nothing a browser could change without the signature failing.

export const b64url = (b: Uint8Array): string => {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export function unb64url(s: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return undefined;
  try {
    const bin = atob(
      s.replace(/-/g, "+").replace(/_/g, "/") +
        "=".repeat((4 - (s.length % 4)) % 4),
    );
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

/** 32 random bytes, base64url: states, nonces and PKCE verifiers (43 characters). */
export const randomToken = (): string =>
  b64url(crypto.getRandomValues(new Uint8Array(32)));

export async function sha256b64url(s: string): Promise<string> {
  return b64url(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)),
    ),
  );
}

const keys = new Map<string, Promise<CryptoKey>>();
function hmacKey(secret: string): Promise<CryptoKey> {
  let k = keys.get(secret);
  if (k === undefined) {
    // Domain-separated from any other use of the same secret.
    k = crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(`githost-signin:${secret}`),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    keys.set(secret, k);
  }
  return k;
}

/** AUTH_SECRET as seal and unseal take it: unset and empty are the same, no secret. */
export const sealSecret = (v: string | undefined): string | undefined =>
  v !== undefined && v !== "" ? v : undefined;

/** `payload.signature`; the payload carries its own expiry (`exp`, ms) and purpose (`use`). */
export async function seal(
  secret: string,
  use: string,
  value: Record<string, unknown>,
  ttlMs: number,
): Promise<string> {
  if (secret === "") throw new Error("seal: no secret (AUTH_SECRET)");
  const body = b64url(
    new TextEncoder().encode(
      JSON.stringify({ ...value, use, exp: Date.now() + ttlMs }),
    ),
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      await hmacKey(secret),
      new TextEncoder().encode(body),
    ),
  );
  return `${body}.${b64url(sig)}`;
}

/** The sealed value, or undefined if it's missing, was tampered with, is for another use, or has expired. */
export async function unseal<T extends Record<string, unknown>>(
  secret: string,
  use: string,
  sealed: string | undefined,
): Promise<T | undefined> {
  // No secret, no seal: an HMAC under the empty key is one anyone can make.
  if (secret === "") return undefined;
  if (sealed === undefined || sealed === "" || sealed.length > 4096)
    return undefined;
  const [body, sig, extra] = sealed.split(".");
  if (
    body === undefined ||
    body === "" ||
    sig === undefined ||
    sig === "" ||
    extra !== undefined
  )
    return undefined;
  const s = unb64url(sig);
  if (s === undefined) return undefined;
  if (
    !(await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      s,
      new TextEncoder().encode(body),
    ))
  )
    return undefined;
  const raw = unb64url(body);
  if (raw === undefined) return undefined;
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return undefined;
  }
  if (
    typeof v !== "object" ||
    v === null ||
    !("use" in v) ||
    v.use !== use ||
    !("exp" in v) ||
    typeof v.exp !== "number" ||
    v.exp <= Date.now()
  )
    return undefined;
  return v as T;
}
